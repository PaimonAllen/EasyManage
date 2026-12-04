import { readResponse, type AdminAuthentication } from "./client";

const base = "/api/v1/data-backup";

export type BackupMode = "quick" | "compare" | "incremental" | "mirror";
export type BackupStatus = "running" | "completed" | "interrupted" | "failed" | "discarded";
export type EntryKind = "file" | "directory" | "symlink" | "special";
export type DifferenceStatus = "different" | "type_mismatch" | "only_left" | "only_right" | "unsupported";

export interface BackupEndpoint {
  node_id: string;
  path: string;
  auth: AdminAuthentication;
}

export interface BackupProgress {
  phase: string;
  attempt: number;
  left_entries: number;
  right_entries: number;
  left_checked_bytes: number;
  right_checked_bytes: number;
  files: number;
  processed_files: number;
  unchanged_files: number;
  total_bytes: number;
  sent_bytes: number;
  reused_bytes: number;
  resumed_bytes: number;
  apply_entries: number;
  applied_entries: number;
}

export interface BackupSummary {
  left_entries: number;
  right_entries: number;
  equal: number;
  changed: number;
  only_left: number;
  only_right: number;
  unsupported: number;
  pages: number;
}

export interface BackupJob {
  id: string;
  mode: BackupMode;
  status: BackupStatus;
  left_node: string;
  right_node: string;
  left_path: string;
  right_path: string;
  progress: BackupProgress;
  summary: BackupSummary | null;
  snapshots: string[];
  report_available: boolean;
  message: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

export interface EntryView {
  kind: EntryKind;
  size?: number;
  sha256?: string;
  target?: string;
}

export interface Difference {
  path: string;
  status: DifferenceStatus;
  left?: EntryView;
  right?: EntryView;
}

function get(path: string, signal?: AbortSignal) {
  return fetch(base + path, { cache: "no-store", signal });
}

function post(path: string, data?: unknown, signal?: AbortSignal) {
  return fetch(base + path, {
    method: "POST",
    headers: data === undefined ? undefined : { "Content-Type": "application/json" },
    body: data === undefined ? undefined : JSON.stringify(data),
    cache: "no-store",
    signal: signal ?? AbortSignal.timeout(15_000),
  });
}

export async function openBackupSession(signal?: AbortSignal): Promise<void> {
  const response = await post("/session", undefined, signal);
  if (!response.ok) await readResponse(response);
}

export async function fetchBackupAccess(node: string, signal?: AbortSignal): Promise<{ saved: boolean }> {
  return readResponse(await get("/access/" + encodeURIComponent(node), signal));
}

export async function fetchBackupJobs(signal?: AbortSignal): Promise<BackupJob[]> {
  return readResponse(await get("/jobs", signal));
}

export async function fetchBackupReport(id: string, page: number, signal?: AbortSignal): Promise<Difference[]> {
  return readResponse(await get("/jobs/" + encodeURIComponent(id) + "/report/" + page, signal));
}

export async function startBackup(left: BackupEndpoint, right: BackupEndpoint, mode: BackupMode, confirmed: boolean): Promise<{ id: string }> {
  return readResponse(await post("/jobs", { left, right, mode, confirmed }));
}

export async function resumeBackup(id: string, left_auth: AdminAuthentication, right_auth: AdminAuthentication, confirmed: boolean): Promise<{ id: string }> {
  return readResponse(await post("/jobs/" + encodeURIComponent(id) + "/resume", { left_auth, right_auth, confirmed }));
}

export async function discardBackup(id: string, right_auth: AdminAuthentication): Promise<{ id: string }> {
  return readResponse(await post("/jobs/" + encodeURIComponent(id) + "/discard", { right_auth, confirmed: true }));
}

export async function pauseBackup(id: string): Promise<void> {
  const response = await post("/jobs/" + encodeURIComponent(id) + "/pause");
  if (!response.ok) await readResponse(response);
}
