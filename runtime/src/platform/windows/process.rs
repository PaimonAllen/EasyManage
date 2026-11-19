use easymanage_protocol::{PlatformProcessMetric, ServiceResourceMetric};
use std::sync::OnceLock;
use std::time::Duration;
use win32job::Job;

// One private, unlimited accounting job for the lifetime of this Agent, including
// pause/resume. Never attach to the invoking shell or to an existing named job.
fn accounting_job() -> Option<&'static Job> {
    static JOB: OnceLock<Option<Job>> = OnceLock::new();
    JOB.get_or_init(|| {
        let job = Job::create().ok()?;
        job.assign_current_process().ok()?;
        Some(job)
    })
    .as_ref()
}
use std::time::Instant;
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
pub struct ProcessSampler {
    system: System,
    last: Option<Instant>,
    job_cpu: Option<Duration>,
    exited_baseline: Option<(Duration, u64)>,
}
impl Default for ProcessSampler {
    fn default() -> Self {
        let _ = accounting_job();
        Self {
            system: System::new(),
            last: None,
            job_cpu: None,
            exited_baseline: None,
        }
    }
}

impl ProcessSampler {
    pub fn sample(&mut self) -> PlatformProcessMetric {
        let pid = Pid::from_u32(std::process::id());
        let job = accounting_job();
        let members = job.and_then(|job| job.query_process_id_list().ok());
        let pids: Vec<_> = members
            .as_ref()
            .map(|ids| ids.iter().copied().map(Pid::from).collect())
            .unwrap_or_else(|| vec![pid]);
        self.system.refresh_processes_specifics(
            ProcessesToUpdate::Some(&pids),
            true,
            ProcessRefreshKind::nothing()
                .with_cpu()
                .with_memory()
                .with_disk_usage(),
        );
        let now = Instant::now();
        let elapsed = self
            .last
            .replace(now)
            .map(|last| now.duration_since(last).as_secs_f64())
            .filter(|s| *s > 0.0);
        let process = self.system.process(pid);
        let cores = std::thread::available_parallelism().map_or(1, usize::from) as f64;
        let mut exited_cpu = None;
        let accounting = job.and_then(|job| job.query_basic_and_io_accounting_info().ok());
        let total_cpu = accounting
            .as_ref()
            .map(|a| a.total_user_time + a.total_kernel_time);
        let previous_cpu = std::mem::replace(&mut self.job_cpu, total_cpu);
        let previous_exited = self.exited_baseline.take();
        let service = accounting.map(|a| {
            let total = a.total_user_time + a.total_kernel_time;
            // At two consecutive boundaries with only our process alive, the
            // remaining interval CPU belongs to children which have exited.
            if a.active_processes == 1
                && let Some(process) = process
            {
                let own = process.accumulated_cpu_time();
                self.exited_baseline = Some((total, own));
                if let (Some((old_total, old_own)), Some(seconds)) = (previous_exited, elapsed)
                    && let Some(delta) = total.checked_sub(old_total)
                    && let Some(own_delta) = own.checked_sub(old_own)
                {
                    exited_cpu = Some(
                        delta
                            .saturating_sub(Duration::from_millis(own_delta))
                            .as_secs_f64()
                            * 100.0
                            / seconds,
                    );
                }
            }
            // Private committed bytes, summed only for a stable member list.
            let private_bytes = members.as_ref().and_then(|before| {
                let after = job?.query_process_id_list().ok()?;
                if before != &after {
                    return None;
                }
                pids.iter().try_fold(0u64, |sum, p| {
                    sum.checked_add(self.system.process(*p)?.virtual_memory())
                })
            });
            ServiceResourceMetric {
                unit: "easymanage-agent-windows-job.service".into(),
                cpu_percent_of_one_core: previous_cpu
                    .and_then(|old| total.checked_sub(old))
                    .zip(elapsed)
                    .map(|(delta, seconds)| delta.as_secs_f64() * 100.0 / seconds),
                memory_current_bytes: private_bytes,
                disk_read_bytes_per_second: None,
                disk_written_bytes_per_second: None,
            }
        });
        PlatformProcessMetric {
            pid: pid.as_u32(),
            sample_interval_seconds: elapsed,
            cpu_percent_of_one_core: elapsed
                .and_then(|_| process.map(|p| f64::from(p.cpu_usage()))),
            cpu_percent_of_host: elapsed
                .and_then(|_| process.map(|p| (f64::from(p.cpu_usage()) / cores).min(100.0))),
            resident_memory_bytes: process.map(|p| p.memory()),
            children_cpu_percent_of_one_core: exited_cpu,
            // Windows GetProcessIoCounters includes cached, network and device I/O.
            logical_read_bytes_per_second: elapsed
                .and_then(|s| process.map(|p| p.disk_usage().read_bytes as f64 / s)),
            logical_written_bytes_per_second: elapsed
                .and_then(|s| process.map(|p| p.disk_usage().written_bytes as f64 / s)),
            service,
            disk_read_bytes_per_second: None,
            disk_written_bytes_per_second: None,
        }
    }
}
