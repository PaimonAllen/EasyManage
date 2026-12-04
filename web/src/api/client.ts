import type { LiveNodeListResponse, NodeListResponse, NodeMetricHistory, PermissionCheck, PlatformProcessMetric, PlatformStorageMetric } from "../types/monitoring";
import type { CollectionPolicy } from "../types/monitoring";
import { serializeMachineRequest, type MachineAuthentication, type MachineDeploymentMode } from "../lib/machineAuthentication";
import type { NetworkActivity } from "../types/monitoring";

export interface PlatformNetworkStatus {
  generated_at:string; server:NetworkActivity; agents_available:boolean;
  agents:{node_id:string;hostname:string;last_seen:string;monitoring_paused?:boolean;activity:NetworkActivity|null}[];
}
export async function fetchPlatformNetwork(signal?:AbortSignal):Promise<PlatformNetworkStatus|null>{
  const response=await fetch("/api/v1/platform-network",{cache:"no-store",signal});
  if(response.status===404)return null;
  return readResponse(response);
}

export interface CollectionSettingsStatus {
  policy: CollectionPolicy;
  items: { key: Exclude<keyof CollectionPolicy, "revision" | "users_enabled" | "permissions_enabled" | "proxy_enabled">; title: string; description: string; minimum: number; maximum: number; default_seconds: number }[];
  agents: { node_id: string; hostname: string; last_seen: string; applied_policy: CollectionPolicy | null; inventory_intervals?: boolean; users_enabled: boolean; permissions_enabled: boolean; proxy_enabled?: boolean }[];
}

export async function saveProxyCollection(nodeId:string,enabled:boolean,expectedEnabled:boolean):Promise<{enabled:boolean;message:string}> {
  return readResponse(await fetch(`/api/v1/nodes/${encodeURIComponent(nodeId)}/proxy-collection`, {
    method:"POST",headers:{"Content-Type":"application/json"},cache:"no-store",
    body:JSON.stringify({enabled,expected_enabled:expectedEnabled}),signal:AbortSignal.timeout(15_000),
  }));
}

export async function savePermissionCollection(nodeId: string, enabled: boolean, expectedEnabled: boolean): Promise<{enabled:boolean;message:string}> {
  return readResponse(await fetch(`/api/v1/nodes/${encodeURIComponent(nodeId)}/permission-collection`, {
    method:"POST",headers:{"Content-Type":"application/json"},cache:"no-store",
    body:JSON.stringify({enabled,expected_enabled:expectedEnabled}),signal:AbortSignal.timeout(15_000),
  }));
}

export async function saveUserCollection(nodeId: string, enabled: boolean, expectedEnabled: boolean): Promise<{enabled:boolean;message:string}> {
  return readResponse(await fetch(`/api/v1/nodes/${encodeURIComponent(nodeId)}/user-collection`, {
    method:"POST",headers:{"Content-Type":"application/json"},cache:"no-store",
    body:JSON.stringify({enabled,expected_enabled:expectedEnabled}),signal:AbortSignal.timeout(15_000),
  }));
}

export async function fetchCollectionSettings(signal?: AbortSignal): Promise<CollectionSettingsStatus> {
  return readResponse<CollectionSettingsStatus>(await fetch("/api/v1/collection-settings", { cache: "no-store", signal }));
}

export async function saveCollectionSettings(policy: CollectionPolicy): Promise<{ policy: CollectionPolicy; message: string }> {
  return readResponse(await fetch("/api/v1/collection-settings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(policy), cache: "no-store", signal: AbortSignal.timeout(15_000) }));
}

export interface PermissionReview {
  node_id: string;
  check: PermissionCheck;
  note: string;
  marked_at: string;
}

export async function fetchPermissionReviews(signal?: AbortSignal): Promise<PermissionReview[]> {
  const response = await readResponse<{ reviews: PermissionReview[] }>(await fetch("/api/v1/permission-reviews", { cache: "no-store", signal }));
  return response.reviews;
}

export async function markPermissionReview(nodeId: string, check: PermissionCheck, accepted: boolean, note: string): Promise<void> {
  await readResponse(await fetch(`/api/v1/nodes/${encodeURIComponent(nodeId)}/permission-review`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ check, accepted, note }), cache: "no-store", signal: AbortSignal.timeout(15_000),
  }));
}

export interface PlatformConfig {
  documentation_url: string;
  operations_enabled: boolean;
}

export interface OperationTarget {
  platform?: "linux"|"windows";
  node_id: string;
  hostname: string;
  host: string;
  port: number;
  default_user: string;
  elevation_available: boolean;
  update_available?: boolean;
  update_state?: "available" | "current" | "not_published" | "untrusted_target" | "unknown_installed";
  restart_available?: boolean;
}

export interface ManagedMachine {
  platform?: "linux"|"windows";
  agent_service_state?:string|null; agent_service_desired_stopped?:boolean; agent_service_revision?:number;
  agent_service_last_error?:string|null; agent_stop_available?:boolean;
  node_id: string; hostname: string; display_name: string | null; note: string;
  deleted_at: string | null; last_seen: string; host: string | null; port: number | null;
  username: string | null; manageable: boolean;
  connection_mode?: "auto" | "direct" | "ssh";
  credentials_saved?: boolean;
  saved_credentials_usable?: boolean;
  deployment_mode?: MachineDeploymentMode | null;
  redeploy_available?: boolean;
  monitoring_paused?: boolean;
  monitoring_revision?: number;
  monitoring_applied_revision?: number | null;
  monitoring_supported?: boolean;
  monitoring_reported_revision?: number | null;
  control_seen_at?: string | null;
  ssh_transport?: {status: string; connections: number; limit: number; scan_connections?: number; scan_limit?: number; remote_port: number | null; reconnects: number; retry_attempt?: number; retry_limit?: number; retry_interval_seconds?: number; last_error?: string | null} | null;
}
export interface MachineStatus {
  machines: ManagedMachine[]; candidate_available: boolean; platform_candidates?: {linux:boolean;windows:boolean}; ca_available: boolean; registry_writable: boolean;
}
export interface MachineDeployment {
  node_id: string; status: "running" | "success" | "failed"; progress: number;
  events: { at: string; message: string }[];
}
export async function fetchMachines(signal?: AbortSignal): Promise<MachineStatus> {
  return readResponse(await fetch("/api/v1/machines", { cache: "no-store", signal }));
}
export async function setMachineMonitoring(machine: ManagedMachine, paused: boolean): Promise<{message:string}> {
  return readResponse(await fetch(`/api/v1/machines/${encodeURIComponent(machine.node_id)}/monitoring`, {
    method:"POST", headers:{"Content-Type":"application/json"}, cache:"no-store", signal:AbortSignal.timeout(10_000),
    body:JSON.stringify({confirmation:machine.node_id, paused, expected_revision:machine.monitoring_revision}),
  }));
}
export async function stopMachineAgent(machine:ManagedMachine,credentials:AdminAuthentication):Promise<{message:string}> {
  return readResponse(await fetch(`/api/v1/machines/${encodeURIComponent(machine.node_id)}/agent/stop`,{
    method:"POST",headers:{"Content-Type":"application/json"},cache:"no-store",signal:AbortSignal.timeout(110_000),
    body:JSON.stringify({confirmation:machine.node_id,expected_revision:machine.agent_service_revision,credentials}),
  }));
}
export async function probeMachine(host: string, port: number): Promise<{fingerprint: string; message: string}> {
  return readResponse(await fetch("/api/v1/machines/probe", { method: "POST", headers: {"Content-Type":"application/json"},
    body: JSON.stringify({host, port}), cache:"no-store", signal:AbortSignal.timeout(30_000) }));
}
export async function addMachine(request: {platform?: "linux"|"windows"; pwsh_path?:string; host: string; port: number; display_name: string; server_url: string; fingerprint: string; username: string; deployment_mode?: MachineDeploymentMode; connection_mode?: "auto" | "direct" | "ssh"} & MachineAuthentication): Promise<{job_id: string; job_key: string; node_id: string}> {
  const body = serializeMachineRequest(request);
  return readResponse(await fetch("/api/v1/machines", { method:"POST", headers:{"Content-Type":"application/json"},
    body, cache:"no-store", signal:AbortSignal.timeout(20_000) }));
}
export async function manageMachineSsh(id: string, request: {action: "connect" | "disconnect" | "forget"; username: string; use_saved?: boolean} & Partial<MachineAuthentication>): Promise<{message:string}> {
  const body=serializeMachineRequest(request);
  return readResponse(await fetch(`/api/v1/machines/${encodeURIComponent(id)}/ssh`, {method:"POST", headers:{"Content-Type":"application/json"},
    body, cache:"no-store", signal:AbortSignal.timeout(110_000)}));
}
export async function redeployMachine(id: string, request: {confirmation:string;username:string;server_url:string;connection_mode:"auto"|"direct"|"ssh";use_saved?:boolean;administrator?:AdminAuthentication} & Partial<MachineAuthentication>): Promise<{job_id:string;job_key:string;node_id:string}> {
  const body=serializeMachineRequest(request);
  return readResponse(await fetch(`/api/v1/machines/${encodeURIComponent(id)}/redeploy`,{method:"POST",headers:{"Content-Type":"application/json"},
    body,cache:"no-store",signal:AbortSignal.timeout(20_000)}));
}
export async function fetchMachineJob(id: string, key: string, signal?: AbortSignal): Promise<MachineDeployment> {
  return readResponse(await fetch(`/api/v1/machines/jobs/${encodeURIComponent(id)}`, { headers:{Authorization:`Bearer ${key}`}, cache:"no-store", signal }));
}
export async function changeMachine(id: string, request: {action: "edit"|"delete"|"restore"; display_name: string; note: string; confirmation: string; username: string; password: string; auth_scope: "target"|"platform_admin"}): Promise<{message: string}> {
  return readResponse(await fetch(`/api/v1/machines/${encodeURIComponent(id)}/manage`, { method:"POST", headers:{"Content-Type":"application/json"},
    body:JSON.stringify(request), cache:"no-store", signal:AbortSignal.timeout(45_000) }));
}

export interface RecoveryStatus {
  database_healthy: boolean;
  platform_restart_available: boolean;
  message: string;
}

export async function fetchRecoveryStatus(signal?: AbortSignal): Promise<RecoveryStatus> {
  return readResponse(await fetch("/api/v1/operations/recovery", { cache: "no-store", signal }));
}

export type AdminAuthentication = {use_saved: true} | {username: string; password?: string; private_key?: string; passphrase?: string; sudo_password?: string};
function adminCredentialsPath(nodeId: string | null): string {
  return nodeId === null ? "/api/v1/platform/admin-credentials" : `/api/v1/nodes/${encodeURIComponent(nodeId)}/admin-credentials`;
}
export async function fetchAdminCredentials(nodeId: string | null, signal?: AbortSignal): Promise<{available: boolean}> {
  return readResponse(await fetch(adminCredentialsPath(nodeId), {cache:"no-store", signal}));
}
export async function saveAdminCredentials(nodeId: string | null, credentials: AdminAuthentication): Promise<{available:boolean}> {
  return readResponse(await fetch(adminCredentialsPath(nodeId), {method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(credentials), cache:"no-store", signal:AbortSignal.timeout(70_000)}));
}
export async function forgetAdminCredentials(nodeId: string | null): Promise<void> {
  await readResponse(await fetch(adminCredentialsPath(nodeId), {method:"DELETE", cache:"no-store", signal:AbortSignal.timeout(15_000)}));
}

export async function forceRestartService(nodeId: string | null, credentials: AdminAuthentication, signal?: AbortSignal): Promise<{ status: string; message: string }> {
  const path = nodeId === null ? "/api/v1/platform/force-restart" : `/api/v1/nodes/${encodeURIComponent(nodeId)}/agent/force-restart`;
  return readResponse(await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(credentials), cache: "no-store", signal }));
}

export interface PlatformUpdateStatus {
  supported: boolean;
  update_available: boolean;
  candidate_sha256?: string | null;
  published_at?: string | null;
  message: string;
  last_result?: {status: "scheduled" | "installing" | "success" | "failed"; sha256: string; message?: string};
}

export async function fetchPlatformUpdateStatus(signal?: AbortSignal): Promise<PlatformUpdateStatus> {
  return readResponse(await fetch("/api/v1/platform/update", {cache: "no-store", signal}));
}

export async function updatePlatform(credentials: AdminAuthentication, candidateSha256: string, signal?: AbortSignal): Promise<{message: string}> {
  return readResponse(await fetch("/api/v1/platform/update", {method: "POST", headers: {"Content-Type": "application/json"},
    body: JSON.stringify({...credentials, candidate_sha256: candidateSha256}), cache: "no-store", signal}));
}

export interface PlatformHealthStatus {
  generated_at: string;
  platform: { api_healthy: boolean; database_healthy: boolean; database_latency_ms: number; version: string };
  platform_process: PlatformProcessMetric | null;
  platform_process_collected_at?: string | null;
  platform_hostname: string;
  sample_policy?: { server_process_seconds: number; report_seconds: number };
  nodes: { node_id: string; hostname: string; agent_version: string; last_seen: string; monitoring_paused?: boolean; agent_to_platform_healthy: boolean; agent_process: PlatformProcessMetric | null; agent_process_collected_at: string | null }[];
  platform_to_nodes: { node_id: string; hostname: string; host: string; port: number; ssh_tcp_reachable: boolean }[];
  target_error: string | null;
  check_meaning: string;
}

export interface ProcessMetricSummary {
  time_weighted_average?: number | null;
  observed_seconds?: number | null;
  total?: number | null;
  average: number | null;
  maximum: number | null;
  samples: number;
}

export interface ProcessWindowSummary {
  cpu_percent_of_one_core?: ProcessMetricSummary;
  service_cpu_percent_of_one_core?: ProcessMetricSummary;
  service_memory_current_bytes?: ProcessMetricSummary;
  sample_count: number;
  first_sample_at: string | null;
  last_sample_at: string | null;
  cpu_percent_of_host: ProcessMetricSummary;
  resident_memory_bytes: ProcessMetricSummary;
  disk_read_bytes_per_second: ProcessMetricSummary;
  disk_written_bytes_per_second: ProcessMetricSummary;
}

export interface StorageWindowSummary {
  total_bytes: ProcessMetricSummary;
  last_sample_at: string | null;
  latest: PlatformStorageMetric | null;
}

export interface PlatformPerformanceStatus {
  generated_at: string;
  window_start: string;
  window_end: string;
  period_seconds: number;
  server: { hostname: string; stats: ProcessWindowSummary; storage?: StorageWindowSummary | null };
  agents: { node_id: string; hostname: string; online: boolean; last_seen: string; stats: ProcessWindowSummary; storage?: StorageWindowSummary | null }[];
}

export interface GiteaStatus {
  generated_at: string;
  healthy: boolean;
  message: string;
  version: string | null;
  latency_ms: number;
  checks: Record<string, { status: string; time?: string }[]> | null;
  source: string;
}

export interface GiteaAccount {
  id: number;
  login: string;
  full_name: string | null;
  created: string | null;
  last_login: string | null;
  is_admin: boolean | null;
  account_status: "normal" | "inactive" | "prohibited" | "restricted" | "unknown";
}

export interface GiteaAccounts {
  generated_at: string;
  scope: "complete" | "partial" | "public" | "unavailable";
  users: GiteaAccount[];
  total_count: number | null;
  truncated: boolean;
  message: string;
}

export interface ManagedUser {
  native_id?: string|null;
  username: string;
  uid: number;
  gid: number;
  home: string;
  shell: string;
  display_name: string;
  account_status?: "normal" | "restricted" | "invalid" | null;
}

export interface UserOperation {
  username: string;
  password: string;
  action: "list" | "create" | "update" | "delete";
  subject?: string;
  display_name?: string;
  shell?: string;
  groups?: string[];
  confirmation?: string;
}

export async function readResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    let message = `平台接口异常（HTTP ${response.status}）`;
    try {
      const error = (await response.json()) as {
        message?: string;
        error?: string;
      };
      message = error.message ?? error.error ?? message;
    } catch {
      /* Keep the HTTP status when the response is not JSON. */
    }
    throw new Error(message);
  }
  return response.json() as Promise<T>;
}

const nodeViews = new Map<boolean, {etag:string;data:NodeListResponse}>();
export async function fetchNodes(
  signal?: AbortSignal,
  includeSoftware = true,
): Promise<NodeListResponse> {
  const lastNodes = nodeViews.get(includeSoftware);
  const response = await fetch(`/api/v1/nodes?include_software=${includeSoftware}`, {
    cache: "no-store",
    headers: lastNodes ? { "If-None-Match": lastNodes.etag } : {},
    signal,
  });

  if (response.status === 304 && lastNodes) return lastNodes.data;
  const data = await readResponse<NodeListResponse>(response);
  const etag = response.headers.get("etag");
  if (etag) nodeViews.set(includeSoftware, { etag, data });
  else nodeViews.delete(includeSoftware);
  return data;
}

export async function fetchLiveNodes(signal?: AbortSignal): Promise<LiveNodeListResponse> {
  return readResponse<LiveNodeListResponse>(
    await fetch("/api/v1/nodes/live", { cache: "no-store", signal }),
  );
}

export async function fetchNodeHistory(nodeId: string, signal?: AbortSignal): Promise<NodeMetricHistory> {
  return readResponse<NodeMetricHistory>(
    await fetch(`/api/v1/nodes/${encodeURIComponent(nodeId)}/history`, { cache: "no-store", signal }),
  );
}

export async function fetchPlatform(
  signal?: AbortSignal,
): Promise<PlatformConfig> {
  return readResponse<PlatformConfig>(
    await fetch("/api/v1/platform", { cache: "no-store", signal }),
  );
}

export async function fetchTargets(
  signal?: AbortSignal,
): Promise<OperationTarget[]> {
  const result = await readResponse<{ targets: OperationTarget[] }>(
    await fetch("/api/v1/operations/targets", { cache: "no-store", signal }),
  );
  return result.targets;
}

export async function fetchPlatformHealth(signal?: AbortSignal): Promise<PlatformHealthStatus> {
  return readResponse<PlatformHealthStatus>(await fetch("/api/v1/platform-health", { cache: "no-store", signal }));
}

export async function fetchPlatformPerformance(signal?: AbortSignal): Promise<PlatformPerformanceStatus | null> {
  const response = await fetch("/api/v1/platform-performance", { cache: "no-store", signal });
  // A static frontend may be published before the new controller and migration.
  if (response.status === 404) return null;
  return readResponse<PlatformPerformanceStatus>(response);
}

export async function fetchGitea(signal?: AbortSignal): Promise<GiteaStatus> {
  return readResponse<GiteaStatus>(await fetch("/api/v1/gitea", { cache: "no-store", signal }));
}

export async function fetchGiteaAccounts(signal?: AbortSignal): Promise<GiteaAccounts | null> {
  const response = await fetch("/api/v1/gitea/users", { cache: "no-store", signal });
  // A frontend-only publish may precede the control-plane update.
  if (response.status === 404) return null;
  return readResponse<GiteaAccounts>(response);
}

export async function manageUser(nodeId: string, operation: UserOperation, signal?: AbortSignal): Promise<{ accounts?: ManagedUser[]; status?: string; message?: string }> {
  return readResponse(await fetch(`/api/v1/nodes/${encodeURIComponent(nodeId)}/users/manage`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(operation), cache: "no-store", signal,
  }));
}

export async function updateAgent(nodeId: string, credentials?: AdminAuthentication, signal?: AbortSignal): Promise<{ status: string; message: string }> {
  return readResponse(await fetch(`/api/v1/nodes/${encodeURIComponent(nodeId)}/agent/update`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(credentials ?? {}), cache: "no-store", signal,
  }));
}

export async function restartAgent(nodeId: string, credentials?: AdminAuthentication, signal?: AbortSignal): Promise<{ status: string; message: string }> {
  return readResponse(await fetch(`/api/v1/nodes/${encodeURIComponent(nodeId)}/agent/restart`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(credentials ?? {}), cache: "no-store", signal,
  }));
}

export async function elevateNode(
  nodeId: string,
  credentials: AdminAuthentication,
  signal?: AbortSignal,
): Promise<{ message?: string }> {
  return readResponse(
    await fetch(`/api/v1/nodes/${encodeURIComponent(nodeId)}/elevate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(credentials),
      cache: "no-store",
      signal,
    }),
  );
}
