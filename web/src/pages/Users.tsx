import {isWindows} from "../lib/hostPlatform";
import { NodePanel } from "../components/NodePanel";
import { useState } from "react";
import {
  CollectionNotes,
  NodeStatus,
  PrivilegeBadge,
  SnapshotAge,
} from "../components/NodeStatus";
import { PageHeading } from "../components/PageHeading";
import { UserManagement } from "../components/UserManagement";
import { accountState } from "../lib/accountStatus";
import type { OperationTarget } from "../api/client";
import { NodeCollectionToggle, useNodeCollection } from "../components/NodeCollectionControl";
import type { NodeSummary, UserStatus } from "../types/monitoring";

const ADMIN_GROUPS = new Set(["sudo", "wheel", "lab-admins"]);
const SESSION_LABELS: Record<string, string> = {
  windows_logon:"Windows 交互登录",
  terminal: "终端",
  logind: "系统会话",
  ssh: "SSH 进程",
};

function loginDetails(user: UserStatus) {
  const evidence = user.session_evidence;
  if (!evidence) {
    return user.session_sources?.map((source) => SESSION_LABELS[source] ?? source).join(" · ") || "旧版 Agent 未提供来源计数";
  }
  const sources = [
    ["终端", evidence.terminal_records],
    ["系统会话", evidence.logind_sessions],
    ["SSH 进程", evidence.ssh_processes],
  ] as const;
  return sources.map(([label, count]) => `${label} ${count == null ? "未知" : count}`).join(" · ");
}

export function UserCollectionToggle({hostname,enabled,applied,online,busy,onChange}: {
  hostname:string; enabled:boolean|undefined; applied:boolean|undefined; online:boolean;
  busy:boolean; onChange:()=>void;
}) {
  return <NodeCollectionToggle hostname={hostname} label="用户状态采集" enabled={enabled} applied={applied} online={online} busy={busy} onChange={onChange}/>;
}

export function Users({ nodes, targets }: { nodes: NodeSummary[]; targets: OperationTarget[] }) {
  const [query, setQuery] = useState("");
  const [selectedNode, setSelectedNode] = useState("");
  const {settings,settingsError,busy,errors,toggle}=useNodeCollection("users");
  const filteredNodes = nodes.filter(
    (node) => !selectedNode || node.id === selectedNode,
  );
  return (
    <>
      <PageHeading
        eyebrow="People & sessions"
        title="用户状态"
        description="查看各节点的本地账户、会话和进程数"
      />
      <section className="page-content">
        <UserManagement targets={targets} />
        <div className="filters">
          <label className="sr-only" htmlFor="user-search">
            搜索用户名
          </label>
          <input
            id="user-search"
            placeholder="搜索用户名或用户组…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <label className="sr-only" htmlFor="user-node">
            筛选节点
          </label>
          <select
            id="user-node"
            value={selectedNode}
            onChange={(event) => setSelectedNode(event.target.value)}
          >
            <option value="">所有节点</option>
            {nodes.map((node) => (
              <option key={node.id} value={node.id}>
                {node.hostname}
              </option>
            ))}
          </select>
        </div>
        <p className="hint">
          Windows 按 SID 识别本地账户，登录数来自交互式登录会话，账户状态反映是否启用。Linux 按系统普通用户 UID 范围识别，并始终包含 root；无法仅凭账户文件确认是否手工创建。登录线索分别列出终端记录、logind 会话和 SSH 进程，可覆盖部分 VS Code Remote-SSH 等非交互连接；来源可能重复，“至少”数量不可与来源计数相加，未检测到也不等于确定已退出。「状态」只核验登录 Shell 是否可执行，不代表密码、密钥或 SSH 策略一定可用。
        </p>
        <p className="hint">每台机器可独立关闭用户状态采集；不影响其他监控，重启后保留设置。关闭不删除历史；权限检查和工具发现仍可能读取必要的基础账户信息。</p>
        {settingsError&&<p className="form-error" role="alert">{settingsError}</p>}
        {filteredNodes.map((node) => {
          const enabled=settings?.agents.find(agent=>agent.node_id===node.id)?.users_enabled;
          const users = (node.metrics?.users ?? []).filter((user) =>
            `${user.username} ${user.groups.join(" ")}`
              .toLowerCase()
              .includes(query.toLowerCase()),
          );
          return (
            <NodePanel node={node} key={node.id} header={
              <header className="panel-header">
                <div>
                  <h2>
                    {node.hostname} <NodeStatus node={node} />
                  </h2>
                  <p>
                    <SnapshotAge node={node} inventory category="users" />
                  </p>
                </div>
                <div className="user-collection-actions"><PrivilegeBadge node={node} />
                  <UserCollectionToggle hostname={node.hostname} enabled={enabled}
                    applied={node.metrics?.collection_policy?.users_enabled} online={node.online}
                    busy={!!busy[node.id]} onChange={()=>{if(enabled!==undefined)void toggle(node.id,enabled);}}/>
                </div>
              </header>
          } notice={errors[node.id]&&<p className="form-error" role="alert">{errors[node.id]}</p>}>{() => <>
              {enabled===false?<p className="table-empty">用户状态采集已关闭，不展示旧快照。{node.metrics?.collection_policy?.users_enabled===false?"Agent 已确认停止采集。":"等待 Agent 应用；离线或旧版节点暂不能确认。"}</p>:<>
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>用户 / {isWindows(node)?"SID":"UID"}</th>
                      <th>登录状态</th>
                      <th>进程</th>
                      <th>状态</th>
                      <th>用户组</th>
                      <th>Home / Shell</th>
                    </tr>
                  </thead>
                  <tbody>
                    {users.map((user) => (
                      <tr key={user.username}>
                        <td>
                          <strong>{user.username}</strong>
                          {user.uid === 0 && (
                            <span className="badge badge--full">root</span>
                          )}
                          {(user.administrator===true || (user.uid !== 0 && user.groups.some((group) => ADMIN_GROUPS.has(group)))) && (
                            <span className="badge badge--admin">admin</span>
                          )}
                          <small>
                            {user.native_id ? `SID ${user.native_id}` : `UID ${user.uid} · GID ${user.gid}`}
                          </small>
                        </td>
                        <td>
                          <span
                            className={
                              (user.sessions ?? 0) > 0 ? "positive" : "muted"
                            }
                          >
                            {user.sessions == null
                              ? "登录状态未知"
                              : user.sessions > 0
                                ? `检测到登录 · 至少 ${user.sessions} 条`
                                : "未检测到登录"}
                          </span>
                          <small className="session-evidence">{loginDetails(user)}</small>
                        </td>
                        <td className="number">{user.process_count ?? "—"}</td>
                        <td title="仅核验登录 Shell；不代表密码、密钥或 SSH 策略可用">
                          <span className={accountState(user.account_status).className}>
                            {accountState(user.account_status).label}
                          </span>
                        </td>
                        <td>
                          <div className="tags">
                            {user.groups.map((group) => (
                              <span key={group}>{group}</span>
                            ))}
                          </div>
                        </td>
                        <td>
                          <code>{user.home}</code>
                          <small>{user.shell}</small>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {users.length === 0 && (
                  <p className="table-empty">
                    {query
                      ? "没有匹配的用户"
                      : "暂未收到用户清单，请等待新版 Agent 采集。"}
                  </p>
                )}
              </div>
              <CollectionNotes
                node={node}
                components={["user", "session", "process"]}
              />
              </>}
            </>}</NodePanel>
          );
        })}
      </section>
    </>
  );
}
