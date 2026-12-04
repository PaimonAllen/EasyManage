import { useEffect, useRef, useState } from "react";
import { fetchTargets, type AdminAuthentication, type OperationTarget } from "../api/client";
import {
  discardBackup, fetchBackupAccess, fetchBackupJobs, fetchBackupReport, openBackupSession,
  pauseBackup, resumeBackup, startBackup, type BackupJob, type BackupMode, type Difference, type EntryView,
} from "../api/dataBackup";
import { SshAuthenticationFields } from "../components/MachineManagement";
import { formatBytes, formatDate } from "../lib/format";
import type { MachineAuthMethod } from "../lib/machineAuthentication";
import "./DataBackup.css";

const modeName = {
  quick: "大小对比", compare: "完全对比", incremental: "增量同步", mirror: "全量同步",
};
const statusName = {
  running: "后台运行", completed: "已完成", interrupted: "已中断", failed: "失败", discarded: "已结束",
};
const phaseName: Record<string, string> = {
  connecting: "连接两端节点", scanning: "读取目录", hashing: "在两端计算 SHA-256",
  transferring: "传输并校验文件", rechecking: "复核两端目录", applying: "归档并应用变更",
  verifying: "验证同步结果", snapshots: "整理目标快照", saving: "保存对比结果", reconnecting: "连接中断，正在重连",
};
const diffName = {
  only_left: "仅左侧", only_right: "仅右侧", different: "有差异",
  type_mismatch: "类型不同", unsupported: "特殊文件",
};

function isSync(mode: BackupMode) {
  return mode === "incremental" || mode === "mirror";
}

function message(error: unknown) {
  return error instanceof Error ? error.message : "备份操作失败，请重试";
}

function useEndpoint(targets: OperationTarget[], ready: boolean) {
  const [node, setNode] = useState("");
  const [path, setPath] = useState("");
  const [username, setUsername] = useState("");
  const [manual, setManual] = useState(false);
  const [access, setAccess] = useState<{ node: string; saved: boolean }>();
  const [method, setMethod] = useState<MachineAuthMethod>("password");
  const password = useRef<HTMLInputElement>(null);
  const key = useRef<HTMLInputElement>(null);
  const passphrase = useRef<HTMLInputElement>(null);
  const saved = access?.node === node && access.saved;
  const useSaved = saved && !manual;

  function clear() {
    for (const input of [password.current, key.current, passphrase.current]) {
      if (input) input.value = "";
    }
  }

  function changeNode(value: string) {
    clear();
    setNode(value);
    setManual(false);
    setMethod("password");
    setUsername(targets.find(target => target.node_id === value)?.default_user ?? "");
  }

  useEffect(() => {
    if (!ready || !node) return;
    const request = new AbortController();
    void fetchBackupAccess(node, request.signal).then(response => {
      if (!request.signal.aborted) setAccess({ node, saved: response.saved });
    }).catch(() => {
      if (!request.signal.aborted) setAccess({ node, saved: false });
    });
    return () => request.abort();
  }, [node, ready]);

  async function credentials(side: string): Promise<AdminAuthentication> {
    if (useSaved) return { use_saved: true };
    const user = username.trim();
    if (!user) throw new Error("请输入" + side + " SSH 用户名");
    if (method === "password") {
      if (!password.current?.value) throw new Error("请输入" + side + " SSH 密码");
      return { username: user, password: password.current.value };
    }
    const file = key.current?.files?.[0];
    if (!file || file.size > 12 * 1024) throw new Error("请选择" + side + " SSH 私钥文件（最大 12 KiB）");
    const private_key = await file.text();
    if (!private_key.startsWith("-----BEGIN ")) throw new Error(side + "的文件需要是 OpenSSH 或 PEM 私钥");
    return { username: user, private_key, passphrase: passphrase.current?.value || undefined };
  }

  return {
    node, path, username, saved, useSaved, method, password, key, passphrase,
    changeNode, setPath, setUsername, setManual, setMethod, credentials, clear,
  };
}

function EndpointFields({ side, fields, targets, busy, lockPath, authNeeded }: {
  side: "left" | "right";
  fields: ReturnType<typeof useEndpoint>;
  targets: OperationTarget[];
  busy: boolean;
  lockPath: boolean;
  authNeeded: boolean;
}) {
  const left = side === "left";
  return (
    <fieldset className={"backup-endpoint backup-endpoint--" + side}>
      <legend>{left ? "左侧 · 源目录" : "右侧 · 目标目录"}</legend>
      <label>服务器
        <select value={fields.node} disabled={busy || lockPath} onChange={event => fields.changeNode(event.target.value)}>
          <option value="">选择 Linux 节点</option>
          {targets.map(target => <option key={target.node_id} value={target.node_id}>{target.hostname} · {target.host}</option>)}
        </select>
      </label>
      <label>绝对目录
        <input className="backup-path" placeholder={left ? "/data/source" : "/backup/source"} value={fields.path}
          maxLength={4096} readOnly={lockPath} disabled={busy}
          onChange={event => fields.setPath(event.target.value)} spellCheck={false} autoComplete="off" />
      </label>
      {fields.node && authNeeded && (
        <details className="backup-credentials" key={fields.node} open={!fields.useSaved}>
          <summary>{fields.useSaved ? "SSH 凭据 · 已授权" : "SSH 凭据 · 手动输入"}</summary>
          <div className="backup-credentials-grid">
            {fields.saved && <label>凭据来源
              <select disabled={busy} value={fields.useSaved ? "saved" : "manual"}
                onChange={event => { fields.clear(); fields.setManual(event.target.value === "manual"); }}>
                <option value="saved">使用已授权的凭据</option>
                <option value="manual">手动输入</option>
              </select>
            </label>}
            {!fields.useSaved && <>
              <label>SSH 用户名<input value={fields.username} disabled={busy} autoComplete="off"
                onChange={event => fields.setUsername(event.target.value)} /></label>
              <SshAuthenticationFields method={fields.method} onMethodChange={method => { fields.clear(); fields.setMethod(method); }}
                busy={busy} required={false} passwordRef={fields.password} keyRef={fields.key} passphraseRef={fields.passphrase}
                keyHint="手动提交的 SSH 凭据仅用于本次后台任务。" />
            </>}
          </div>
        </details>
      )}
    </fieldset>
  );
}

function Status({ status }: { status: BackupJob["status"] }) {
  return <span className={"backup-pill backup-pill--" + status}>{statusName[status]}</span>;
}

function Progress({ job }: { job: BackupJob }) {
  const p = job.progress;
  const writing = isSync(job.mode);
  const counted = p.sent_bytes + p.reused_bytes + p.resumed_bytes;
  const applying = p.phase === "applying" && p.apply_entries > 0;
  const transferring = p.phase === "transferring" && p.total_bytes > 0;
  return (
    <div className="backup-progress">
      <strong>{job.status === "running" ? phaseName[p.phase] ?? "正在处理" : statusName[job.status]}</strong>
      {job.status === "running" && <>
        {p.attempt > 1 && <small> · 第 {p.attempt} 次连接</small>}
        <progress aria-label="任务进度" max={applying ? p.apply_entries : transferring ? p.total_bytes : 1}
          value={applying ? p.applied_entries : transferring ? Math.min(counted, p.total_bytes) : undefined} />
      </>}
      <dl className="backup-counters">
        <div><dt>左侧条目</dt><dd>{p.left_entries.toLocaleString("zh-CN")}</dd></div>
        <div><dt>右侧条目</dt><dd>{p.right_entries.toLocaleString("zh-CN")}</dd></div>
        {p.phase === "hashing" && <>
          <div><dt>左侧已读</dt><dd>{formatBytes(p.left_checked_bytes)}</dd></div>
          <div><dt>右侧已读</dt><dd>{formatBytes(p.right_checked_bytes)}</dd></div>
        </>}
        {writing && <>
          <div><dt>传输文件</dt><dd>{p.processed_files} / {p.files}</dd></div>
          <div><dt>本轮已传</dt><dd>{formatBytes(p.sent_bytes)}</dd></div>
          <div><dt>复用旧文件块</dt><dd>{formatBytes(p.reused_bytes)}</dd></div>
          <div><dt>复用暂存块</dt><dd>{formatBytes(p.resumed_bytes)}</dd></div>
          <div><dt>跳过一致文件</dt><dd>{p.unchanged_files}</dd></div>
        </>}
      </dl>
      {job.message && <p className="backup-warning" role="status">{job.message}</p>}
    </div>
  );
}

function DiffCell({ entry, path }: { entry?: EntryView; path: string }) {
  if (!entry) return <td aria-label="缺少此条目">—</td>;
  const type = { file: "文件", directory: "目录", symlink: "符号链接", special: "特殊文件" }[entry.kind];
  return <td>
    <code className="backup-diff__path">{path}</code>
    <span className="backup-diff__meta">
      {type}
      {entry.size !== undefined && <span title={entry.size.toLocaleString("zh-CN") + " 字节"}> · {formatBytes(entry.size)}</span>}
      {entry.target !== undefined && <span className="backup-diff__path">→ {entry.target}</span>}
    </span>
    {entry.sha256 && <code className="backup-hash backup-diff__meta" title="SHA-256">{entry.sha256}</code>}
  </td>;
}

function Comparison({ job }: { job: BackupJob }) {
  const [page, setPage] = useState(0);
  const [result, setResult] = useState<{ page: number; differences: Difference[] }>();
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const pages = job.summary?.pages ?? 0;
  useEffect(() => {
    if (page >= pages || !job.report_available) return;
    const request = new AbortController();
    void fetchBackupReport(job.id, page, request.signal)
      .then(differences => {
        if (!request.signal.aborted) {
          setError("");
          setResult({ page, differences });
        }
      })
      .catch(caught => { if (!request.signal.aborted) setError(message(caught)); });
    return () => request.abort();
  }, [job.id, job.report_available, page, pages, refresh]);

  if (!job.report_available || !job.summary) {
    return <p className="backup-empty">对比快照已按保留规则清理。可重新对比这两个目录。</p>;
  }
  const summary = job.summary;
  const records = result?.page === page ? result.differences : undefined;
  return (
    <section className="backup-report" aria-label="目录对比结果">
      <div className="backup-panel-heading"><h3>{job.mode === "quick" ? "按大小对比" : "SHA-256 对比快照"}</h3></div>
      <dl className="backup-counters">
        <div><dt>{job.mode === "quick" ? "大小与类型一致" : "一致"}</dt><dd>{summary.equal}</dd></div>
        <div><dt>有差异</dt><dd>{summary.changed}</dd></div>
        <div><dt>仅左侧</dt><dd>{summary.only_left}</dd></div>
        <div><dt>仅右侧</dt><dd>{summary.only_right}</dd></div>
        {summary.unsupported > 0 && <div><dt>特殊文件</dt><dd>{summary.unsupported}</dd></div>}
      </dl>
      {!pages && <p className="backup-empty">{job.mode === "quick" ? "目录条目的类型和大小一致。" : "两端文件内容及目录结构一致。"}</p>}
      {error && <p className="alert" role="alert">{error} <button className="button button--small button--secondary"
        onClick={() => { setError(""); setRefresh(value => value + 1); }}>重试</button></p>}
      {pages > 0 && !records && !error && <p className="backup-empty">正在读取对比结果…</p>}
      {records && <div className="backup-diff-scroll">
        <table className="backup-diff">
          <thead><tr><th scope="col">左侧条目</th><th scope="col">差异</th><th scope="col">右侧条目</th></tr></thead>
          <tbody>{records.map((row, index) => <tr key={index}>
            <DiffCell entry={row.left} path={row.path} />
            <td className={"backup-diff__status backup-diff__status--" + row.status}>{diffName[row.status]}</td>
            <DiffCell entry={row.right} path={row.path} />
          </tr>)}</tbody>
        </table>
      </div>}
      {pages > 1 && <div className="backup-pagination">
        <button className="button button--small button--secondary" disabled={page === 0}
          onClick={() => { setError(""); setPage(page - 1); }}>上一页</button>
        <span>{page + 1} / {pages}</span>
        <button className="button button--small button--secondary" disabled={page + 1 >= pages}
          onClick={() => { setError(""); setPage(page + 1); }}>下一页</button>
      </div>}
    </section>
  );
}

type Continuation = { job: BackupJob; action: "resume" | "discard" };

export default function DataBackup() {
  const [targets, setTargets] = useState<OperationTarget[]>([]);
  const [jobs, setJobs] = useState<BackupJob[]>([]);
  const [ready, setReady] = useState(false);
  const [reload, setReload] = useState(0);
  const [selected, setSelected] = useState("");
  const [syncMode, setSyncMode] = useState<BackupMode>("incremental");
  const [continuation, setContinuation] = useState<Continuation>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [initialError, setInitialError] = useState("");
  const [listError, setListError] = useState("");
  const [listLoaded, setListLoaded] = useState(false);
  const sequence = useRef(0);
  const config = useRef<HTMLElement>(null);
  const left = useEndpoint(targets, ready);
  const right = useEndpoint(targets, ready);
  const job = selected ? jobs.find(item => item.id === selected) : jobs[0];
  const running = jobs.some(item => item.status === "running");

  useEffect(() => {
    const request = new AbortController();
    const onError = (caught: unknown) => { if (!request.signal.aborted) setInitialError(message(caught)); };
    void openBackupSession(request.signal).then(() => {
      if (!request.signal.aborted) setReady(true);
    }).catch(onError);
    void fetchTargets(request.signal).then(allTargets => {
      if (!request.signal.aborted) setTargets(allTargets.filter(target => target.platform !== "windows"));
    }).catch(onError);
    return () => request.abort();
  }, [reload]);

  async function refreshJobs(signal?: AbortSignal) {
    const request = ++sequence.current;
    try {
      const current = await fetchBackupJobs(signal);
      if (sequence.current === request && !signal?.aborted) {
        setJobs(current);
        setListLoaded(true);
        setListError("");
      }
    } catch (caught) {
      if (sequence.current === request && !signal?.aborted) setListError(message(caught));
    }
  }

  useEffect(() => {
    if (!ready) return;
    const controller = new AbortController();
    void refreshJobs(controller.signal);
    const timer = window.setInterval(() => void refreshJobs(controller.signal), running ? 2000 : 6000);
    return () => {
      window.clearInterval(timer);
      controller.abort();
    };
  }, [ready, running]);

  const canSubmit = ready && !busy && !running && left.node && right.node && left.path && right.path;
  const name = (id: string) => targets.find(target => target.node_id === id)?.hostname ?? id;

  function select(values: BackupJob) {
    setSelected(values.id);
  }

  function load(fields: BackupJob, action?: Continuation["action"]) {
    setError("");
    left.changeNode(fields.left_node);
    left.setPath(fields.left_path);
    right.changeNode(fields.right_node);
    right.setPath(fields.right_path);
    select(fields);
    setContinuation(action ? { job: fields, action } : undefined);
    config.current?.scrollIntoView({ block: "nearest" });
  }

  async function submit(mode: BackupMode) {
    if (!canSubmit) return;
    let confirmed = false;
    if (continuation?.action === "discard") {
      confirmed = window.confirm("结束原任务并清除待传文件？已归档的旧文件会纳入目标快照。");
      if (!confirmed) return;
    } else if (isSync(mode)) {
      confirmed = window.confirm("同步将以左侧为准更新右侧。右侧多余和被替换的文件将归档，保留最近两次目标快照。\n\n目标目录  " +
        name(right.node) + "  " + right.path + "\n\n继续同步？");
      if (!confirmed) return;
    }
    setBusy(true);
    setError("");
    try {
      const rightAuth = await right.credentials("右侧");
      let result: { id: string };
      if (continuation?.action === "discard") {
        result = await discardBackup(continuation.job.id, rightAuth);
      } else {
        const leftAuth = await left.credentials("左侧");
        result = continuation
          ? await resumeBackup(continuation.job.id, leftAuth, rightAuth, confirmed)
          : await startBackup({ node_id: left.node, path: left.path, auth: leftAuth },
            { node_id: right.node, path: right.path, auth: rightAuth }, mode, confirmed);
      }
      left.clear();
      right.clear();
      setContinuation(undefined);
      setSelected(result.id);
      await refreshJobs();
    } catch (caught) {
      setError(message(caught));
    } finally {
      setBusy(false);
    }
  }

  async function pause(id: string) {
    setBusy(true);
    setError("");
    try {
      await pauseBackup(id);
      await refreshJobs();
    } catch (caught) {
      setError(message(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="backup-page">
      <header className="backup-heading">
        <div><h1>数据备份</h1><p>对比两个 Linux 节点目录，从左向右同步原始文件。</p></div>
      </header>

      {initialError && <div className="alert" role="alert">{initialError} <button className="button button--small button--secondary"
        onClick={() => { setInitialError(""); setReload(value => value + 1); }}>重试加载</button></div>}
      <section ref={config} className="backup-panel backup-config" aria-label="目录配置">
        {continuation && <p className="backup-notice">
          {continuation.action === "discard" ? "验证目标节点后结束任务并清除断点。" : "重新验证两端 SSH 凭据后继续此任务。"}
        </p>}
        <div className="backup-endpoints">
          <EndpointFields side="left" fields={left} targets={targets} busy={busy} lockPath={!!continuation}
            authNeeded={continuation?.action !== "discard"} />
          <span className="backup-direction" aria-hidden="true">→</span>
          <EndpointFields side="right" fields={right} targets={targets} busy={busy} lockPath={!!continuation} authNeeded />
        </div>
        <div className="backup-actions">
          {continuation ? <div>
            <button className="button" disabled={!canSubmit} onClick={() => void submit(continuation.job.mode)}>
              {continuation.action === "resume" ? "继续任务" : "确认结束"}
            </button>
            <button className="button button--secondary" disabled={busy} onClick={() => setContinuation(undefined)}>返回新任务</button>
          </div> : <>
            <div>
              <button className="button button--secondary" disabled={!canSubmit} onClick={() => void submit("quick")}>大小对比</button>
              <button className="button button--secondary" disabled={!canSubmit} onClick={() => void submit("compare")}>完全对比 · SHA-256</button>
            </div>
            <div>
              <select aria-label="同步方式" value={syncMode} disabled={busy}
                onChange={event => setSyncMode(event.target.value as BackupMode)}>
                <option value="incremental">增量同步</option>
                <option value="mirror">全量传输</option>
              </select>
              <button className="button" disabled={!canSubmit} onClick={() => void submit(syncMode)}>从左向右同步 →</button>
            </div>
          </>}
        </div>
        <p className="backup-warning">请填写已存在的目录。同步在服务器后台执行，关闭网页后仍会继续。</p>
        {error && <p className="alert" role="alert">{error}</p>}
      </section>

      <div className="backup-workspace">
        <aside className="backup-panel backup-jobs">
          <div className="backup-panel-heading">
            <h2>任务记录</h2>
            <button className="button button--small button--secondary" disabled={!ready} onClick={() => void refreshJobs()}>刷新</button>
          </div>
          {listError && <p className="backup-warning" role="alert">{listError}</p>}
          {!jobs.length && !listError && <p className="backup-empty">{listLoaded ? "尚未启动任务。" : "正在读取任务…"}</p>}
          <ul className="backup-job-list">
            {jobs.map(item => <li key={item.id}>
              <button type="button" aria-pressed={job?.id === item.id} onClick={() => select(item)}>
                <strong>{modeName[item.mode]}</strong><Status status={item.status} />
                <small>{formatDate(item.created_at)}</small>
                <small className="backup-path" title={item.left_path + " → " + item.right_path}>{item.left_path} → {item.right_path}</small>
              </button>
            </li>)}
          </ul>
        </aside>

        <section className="backup-panel backup-job-panel" aria-label="任务详情">
          {!job ? <><div className="backup-panel-heading"><h2>任务详情</h2></div>
            <p className="backup-empty">选择记录查看对比结果、传输进度或快照。</p></> : <>
            <div className="backup-panel-heading"><h2>{modeName[job.mode]}</h2><Status status={job.status} /></div>
            <div className="backup-job-paths">
              <span>{name(job.left_node)} <code className="backup-path">{job.left_path}</code></span>
              <span aria-hidden="true">→</span>
              <span>{name(job.right_node)} <code className="backup-path">{job.right_path}</code></span>
            </div>
            <Progress job={job} />
            <div className="backup-task-actions">
              <button className="button button--small button--secondary" disabled={busy}
                onClick={() => load(job)}>载入这组目录</button>
              {job.status === "running" && <button className="button button--small button--secondary" disabled={busy}
                onClick={() => void pause(job.id)}>暂停任务</button>}
              {(job.status === "failed" || job.status === "interrupted") && <>
                <button className="button button--small" disabled={busy || running} onClick={() => load(job, "resume")}>
                  {isSync(job.mode) ? "设置续传" : "重试对比"}
                </button>
                {isSync(job.mode) && <button className="button button--small button--secondary" disabled={busy || running}
                  onClick={() => load(job, "discard")}>结束并清理断点</button>}
              </>}
            </div>
            {!isSync(job.mode) && job.status === "completed" && <Comparison key={job.id} job={job} />}
            {job.snapshots.length > 0 && <div className="backup-report">
              <div className="backup-panel-heading"><h3>任务结束时的目标快照</h3></div>
              <ol className="backup-snapshot-list">
                {job.snapshots.map(snapshot => <li key={snapshot}><code>{job.right_path + "/.easymanage-backup/snapshots/" + snapshot}</code></li>)}
              </ol>
            </div>}
          </>}
        </section>
      </div>
    </div>
  );
}
