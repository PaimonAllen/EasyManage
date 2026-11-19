//! Only dedicated scan threads enter idle scheduling; never Tokio pool threads.
use super::OperationsError;
use std::process::{Command, Stdio};

const PRIORITY_ERROR: &str =
    "无法将扫描工作线程设为最低 CPU/I/O 优先级，扫描未启动；请检查 util-linux 和进程调度权限";

fn current_tid() -> Result<String, OperationsError> {
    std::fs::read_link("/proc/thread-self")
        .ok()
        .and_then(|path| path.file_name()?.to_str()?.parse::<u32>().ok())
        .map(|tid| tid.to_string())
        .ok_or_else(|| OperationsError::ssh(PRIORITY_ERROR))
}

fn lower_current_thread() -> Result<(), OperationsError> {
    let tid = current_tid()?;
    // Linux scheduling and niceness are per thread. Never use the process ID
    // or --all-tasks: the monitoring/runtime threads must retain their policy.
    for (program, args) in [
        ("/usr/bin/renice", &["--priority", "19", "--pid"][..]),
        ("/usr/bin/ionice", &["--class", "3", "--pid"][..]),
        ("/usr/bin/chrt", &["--idle", "--pid", "0"][..]),
    ] {
        let succeeded = Command::new(program)
            .args(args)
            .arg(&tid)
            .env_clear()
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|status| status.success());
        if !succeeded {
            return Err(OperationsError::ssh(PRIORITY_ERROR));
        }
    }
    Ok(())
}

pub(super) async fn run<T, F>(work: F) -> Result<T, OperationsError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, OperationsError> + Send + 'static,
{
    let (sender, receiver) = tokio::sync::oneshot::channel();
    // Idle policy cannot always be restored by an unprivileged thread. Give
    // the scan its own lifetime instead of returning it to a shared pool.
    std::thread::Builder::new()
        .name("disk-space-bg".into())
        .spawn(move || {
            let result = lower_current_thread().and_then(|()| work());
            let _ = sender.send(result);
        })
        .map_err(|_| OperationsError::ssh("无法启动独立的低优先级扫描工作线程"))?;
    receiver
        .await
        .map_err(|_| OperationsError::ssh("扫描工作线程异常终止，原文件未修改"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn priorities() -> (i32, String, String) {
        let tid = current_tid().unwrap();
        let stat = std::fs::read_to_string("/proc/thread-self/stat").unwrap();
        let fields: Vec<_> = stat
            .rsplit_once(')')
            .unwrap()
            .1
            .split_whitespace()
            .collect();
        let nice = fields[16].parse().unwrap();
        let cpu = Command::new("/usr/bin/chrt")
            .args(["--pid", &tid])
            .output()
            .unwrap();
        let io = Command::new("/usr/bin/ionice")
            .args(["--pid", &tid])
            .output()
            .unwrap();
        assert!(cpu.status.success() && io.status.success());
        (
            nice,
            String::from_utf8(cpu.stdout).unwrap(),
            String::from_utf8(io.stdout).unwrap(),
        )
    }

    #[tokio::test(flavor = "current_thread")]
    async fn scan_is_idle_and_children_inherit_without_lowering_runtime_or_pool() {
        let before = priorities();
        let ordinary = tokio::task::spawn_blocking(priorities).await.unwrap();
        let (scan, child) = run(|| {
            let child = Command::new("/usr/bin/python3")
                .args([
                    "-I",
                    "-B",
                    "-c",
                    "import os,subprocess; print(os.getpriority(os.PRIO_PROCESS,0), os.sched_getscheduler(0), subprocess.check_output(['/usr/bin/ionice','--pid','0'],text=True).strip())",
                ])
                .output()
                .unwrap();
            assert!(child.status.success());
            Ok((priorities(), String::from_utf8(child.stdout).unwrap()))
        })
        .await
        .unwrap();
        assert_eq!(scan.0, 19);
        assert!(scan.1.contains("SCHED_IDLE"), "{}", scan.1);
        assert_eq!(scan.2.trim(), "idle");
        assert_eq!(child.trim(), "19 5 idle");
        assert_eq!(priorities(), before);
        let after = tokio::task::spawn_blocking(priorities).await.unwrap();
        assert_eq!(after.0, ordinary.0);
        assert_eq!(
            after.1.contains("SCHED_IDLE"),
            ordinary.1.contains("SCHED_IDLE")
        );
        assert_eq!(after.2, ordinary.2);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn panicked_scan_does_not_poison_the_runtime_or_the_next_scan() {
        assert!(
            run::<(), _>(|| panic!("synthetic scan failure"))
                .await
                .is_err()
        );
        assert_eq!(run(|| Ok(7)).await.unwrap(), 7);
    }
}
