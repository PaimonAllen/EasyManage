export interface BenchmarkProfile { kib: number; queue: number; threads: number; random: boolean }
export type Direction = "read" | "write";
export interface BenchmarkRequest { mount: string; size_mib: number; rounds: number; row: number | null }
export interface BenchmarkJob {
  id: string;
  request: BenchmarkRequest;
  started_at: string;
  status: "running" | "cancelling" | "complete" | "cancelled" | "failed";
  message: string;
  released: boolean | null;
  completed: number;
  total: number;
  phase: { row: number; direction: Direction; round: number } | null;
  results: Array<Record<Direction, number | null>>;
}
interface BenchmarkStatus { profiles: BenchmarkProfile[]; job: BenchmarkJob | null }

async function request<T>(node: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch("/api/v1/nodes/" + encodeURIComponent(node) + "/disk-benchmark" + path, {
    method: body === undefined ? "GET" : "POST", cache: "no-store", signal: signal ?? AbortSignal.timeout(30000),
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.message || "磁盘测速请求失败（HTTP " + response.status + "）");
  }
  return response.json();
}
export const benchmarkStatus = (node: string, signal: AbortSignal) => request<BenchmarkStatus>(node, "", undefined, signal);
export const startBenchmark = (node: string, options: BenchmarkRequest) => request<{job: BenchmarkJob}>(node, "", options);
export const cancelBenchmark = (node: string, id: string) => request<{job: BenchmarkJob}>(node, "/" + encodeURIComponent(id) + "/cancel", {});
