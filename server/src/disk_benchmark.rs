//! Short, administrator-initiated DiskSpd runs on a verified node filesystem.
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::Value;

const PRESETS: &str = include_str!("../../deploy/third-party/disk-benchmark/profiles.json");
const LINUX: &str = include_str!("../../deploy/linux/operations/disk-benchmark.py");
const WINDOWS: &str = include_str!("../../deploy/windows/disk-benchmark.ps1");

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Request {
    mount: String,
    size_mib: u16,
    rounds: u8,
    row: Option<u8>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Direction {
    Read,
    Write,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
struct Phase {
    row: u8,
    direction: Direction,
    round: u8,
}

#[derive(Clone, Default, Serialize)]
struct Speeds {
    read: Option<f64>,
    write: Option<f64>,
}

#[derive(Clone, Serialize)]
struct Job {
    id: Uuid,
    request: Request,
    started_at: chrono::DateTime<chrono::Utc>,
    status: &'static str,
    message: &'static str,
    released: Option<bool>,
    completed: u8,
    total: u8,
    phase: Option<Phase>,
    results: [Speeds; 4],
    #[serde(skip)]
    stop: Arc<AtomicBool>,
}

type Handle = Arc<Mutex<Job>>;
#[derive(Clone, Default)]
pub(super) struct Jobs(Arc<Mutex<HashMap<Uuid, Handle>>>);

impl Job {
    fn new(request: Request) -> Self {
        let total = if request.row.is_some() { 2 } else { 8 } * request.rounds;
        Self {
            id: Uuid::new_v4(),
            request,
            started_at: chrono::Utc::now(),
            status: "running",
            message: "正在准备临时文件",
            released: None,
            completed: 0,
            total,
            phase: None,
            results: Default::default(),
            stop: Arc::default(),
        }
    }
    fn active(&self) -> bool {
        matches!(self.status, "running" | "cancelling")
    }
    fn next(&self) -> Option<Phase> {
        if self.completed >= self.total {
            return None;
        }
        let group = self.completed / self.request.rounds;
        Some(Phase {
            row: self.request.row.unwrap_or(group / 2),
            direction: if group % 2 == 0 {
                Direction::Read
            } else {
                Direction::Write
            },
            round: self.completed % self.request.rounds + 1,
        })
    }
}

impl Jobs {
    fn last(&self, node: Uuid) -> Result<Option<Handle>, OperationsError> {
        Ok(self
            .0
            .lock()
            .map_err(|_| OperationsError::busy())?
            .get(&node)
            .cloned())
    }
    fn admit(&self, node: Uuid, request: Request) -> Result<Handle, OperationsError> {
        let mut jobs = self.0.lock().map_err(|_| OperationsError::busy())?;
        let mut active = 0;
        let mut oldest = None;
        for (&key, handle) in jobs.iter() {
            let job = handle.lock().map_err(|_| OperationsError::busy())?;
            if job.active() {
                active += 1;
                if key == node {
                    return Err(OperationsError(StatusCode::CONFLICT, "该机器已有测速任务"));
                }
            } else if oldest.is_none_or(|(_, at)| job.started_at < at) {
                oldest = Some((key, job.started_at));
            }
        }
        if active >= 2 {
            return Err(OperationsError(
                StatusCode::TOO_MANY_REQUESTS,
                "平台已有两项测速在运行",
            ));
        }
        if jobs.len() >= 128
            && !jobs.contains_key(&node)
            && let Some((key, _)) = oldest
        {
            jobs.remove(&key);
        }
        let handle = Arc::new(Mutex::new(Job::new(request)));
        jobs.insert(node, handle.clone());
        Ok(handle)
    }
}

pub(super) fn router() -> Router<OperationsState> {
    Router::new()
        .route(
            "/api/v1/nodes/{node}/disk-benchmark",
            get(status).post(start),
        )
        .route(
            "/api/v1/nodes/{node}/disk-benchmark/{job}/cancel",
            post(cancel),
        )
}

fn response(value: Value) -> Response {
    ([("cache-control", "no-store")], Json(value)).into_response()
}

fn presets() -> Value {
    serde_json::from_str(PRESETS).expect("pinned CrystalDiskMark presets")
}

async fn status(
    State(state): State<OperationsState>,
    Path(node): Path<Uuid>,
) -> Result<Response, OperationsError> {
    let job = state
        .benchmarks
        .last(node)?
        .map(|job| {
            job.lock()
                .map(|j| j.clone())
                .map_err(|_| OperationsError::busy())
        })
        .transpose()?;
    Ok(response(json!({"profiles":presets(),"job":job})))
}

fn target(state: &OperationsState, node: Uuid) -> Result<Target, OperationsError> {
    load_targets(&state.registry)?
        .into_iter()
        .find(|t| t.node_id == node && !t.disabled)
        .ok_or(OperationsError(
            StatusCode::NOT_FOUND,
            "此节点没有可用的可信 SSH 运维目标",
        ))
}

fn administrator(
    state: &OperationsState,
    target: &Target,
    headers: &HeaderMap,
) -> Result<ssh_vault::Saved, OperationsError> {
    if !headers.contains_key("cookie") {
        return Err(OperationsError(
            StatusCode::UNAUTHORIZED,
            "请先验证此节点的管理员凭据",
        ));
    }
    ssh_vault::load_admin(&state.registry, target, headers)
}

fn validate(request: &Request) -> Result<(), OperationsError> {
    if !matches!(request.size_mib, 64 | 256 | 1024)
        || !matches!(request.rounds, 1 | 3 | 5)
        || request.row.is_some_and(|row| row >= 4)
        || request.mount.is_empty()
        || request.mount.len() > 1024
        || request.mount.chars().any(char::is_control)
    {
        return Err(OperationsError::bad_request("测速参数超出支持范围"));
    }
    Ok(())
}

async fn check_volume(
    state: &OperationsState,
    target: &Target,
    request: &Request,
) -> Result<(String, String), OperationsError> {
    agent_service::require_running(&state.pool, target.node_id).await?;
    let record = sqlx::query("SELECT n.architecture,m.metrics->'disks' AS disks FROM nodes n JOIN metrics_latest m ON m.node_id=n.id WHERE n.id=$1 AND n.deleted_at IS NULL AND NOT n.monitoring_paused AND n.last_seen > now() - interval '45 seconds'")
        .bind(target.node_id).fetch_optional(&state.pool).await.map_err(OperationsError::database)?
        .ok_or(OperationsError::bad_request("节点离线或已暂停采集"))?;
    let disks: Value = record
        .try_get("disks")
        .map_err(|_| OperationsError::busy())?;
    let disk = disks
        .as_array()
        .and_then(|items| items.iter().find(|d| d["mount_point"] == request.mount))
        .ok_or(OperationsError::bad_request("请选择节点最近上报的挂载点"))?;
    let fs = disk["file_system"]
        .as_str()
        .unwrap_or("")
        .to_ascii_lowercase();
    let identity = &disk["mount"];
    let dev = identity["device_id"].as_str().unwrap_or("");
    let path = &request.mount;
    let eligible = if target.platform.is_windows() {
        let bytes = path.as_bytes();
        bytes.len() == 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && matches!(bytes[2], b'/' | b'\\')
            && matches!(fs.as_str(), "ntfs" | "refs")
    } else {
        path.starts_with('/')
            && !path.starts_with("//")
            && !["/boot", "/efi"]
                .iter()
                .any(|p| path == p || path.starts_with(&format!("{p}/")))
            && !dev.is_empty()
            && matches!(
                fs.as_str(),
                "ext2" | "ext3" | "ext4" | "xfs" | "btrfs" | "f2fs"
            )
    };
    if !eligible || identity["read_only"] == true || identity["network"] == true {
        return Err(OperationsError::bad_request("需要本地可写的数据卷或系统卷"));
    }
    if disk["available_bytes"].as_u64().unwrap_or(0)
        < (u64::from(request.size_mib) + 2048) * 1024 * 1024
    {
        return Err(OperationsError::bad_request(
            "可用空间不足，测速后至少需要保留 2 GiB",
        ));
    }
    let architecture: String = record
        .try_get("architecture")
        .map_err(|_| OperationsError::busy())?;
    let arch = match architecture.to_ascii_lowercase().as_str() {
        "x86_64" | "amd64" | "x64" => "x64",
        "aarch64" | "arm64" => "arm64",
        "x86" | "i386" | "i686" if target.platform.is_windows() => "x86",
        _ => return Err(OperationsError::bad_request("此节点架构没有对应的测速引擎")),
    };
    let os = if target.platform.is_windows() {
        "windows"
    } else {
        "linux"
    };
    Ok((dev.to_string(), format!("{os}-{arch}.gz")))
}

async fn engine(name: &str) -> Result<Vec<u8>, OperationsError> {
    let dir = std::env::var_os("EASYMANAGE_BENCHMARK_ROOT")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME")
                .map(|h| PathBuf::from(h).join(".easymanage/lib/disk-benchmark"))
        })
        .ok_or_else(OperationsError::registry)?;
    let path = dir.join(name);
    let err = || {
        OperationsError(
            StatusCode::SERVICE_UNAVAILABLE,
            "平台缺少此节点的 DiskSpd 引擎，请安装测速组件",
        )
    };
    use std::os::unix::fs::MetadataExt;
    machines::check_parent(&path).map_err(|_| err())?;
    let uid = std::fs::metadata("/proc/self").map_err(|_| err())?.uid();
    let meta = tokio::fs::symlink_metadata(&path)
        .await
        .map_err(|_| err())?;
    if !meta.is_file()
        || !matches!(meta.len(), 1..=3_145_728)
        || meta.mode() & 0o022 != 0
        || (meta.uid() != uid && meta.uid() != 0)
    {
        return Err(err());
    }
    tokio::fs::read(path).await.map_err(|_| err())
}

async fn start(
    State(state): State<OperationsState>,
    Path(node): Path<Uuid>,
    uri: Uri,
    headers: HeaderMap,
    Json(req): Json<Request>,
) -> Result<Response, OperationsError> {
    validate_origin(&headers, &uri)?;
    validate(&req)?;
    let target = target(&state, node)?;
    let saved = administrator(&state, &target, &headers)?;
    let (device, asset) = check_volume(&state, &target, &req).await?;
    let bytes = engine(&asset).await?;
    let lease = acquire_node_lease(&state.limits, node, false, true)?;
    audit(
        &state.pool,
        node,
        &saved.username,
        "disk-benchmark.start",
        "requested",
    )
    .await?;
    let job = state.benchmarks.admit(node, req.clone())?;
    let snapshot = job.lock().map_err(|_| OperationsError::busy())?.clone();
    let actor = saved.username.clone();
    tokio::spawn(async move {
        let handle = job.clone();
        let result = tokio::task::spawn_blocking(move || {
            let _lease = lease;
            execute(&target, saved, &req, &device, &bytes, &handle)
        })
        .await;
        let outcome = {
            let mut j = job.lock().unwrap_or_else(|e| e.into_inner());
            if j.active() {
                j.status = "failed";
                j.message = match result {
                    Ok(Err(e)) => e.1,
                    _ => "测速进程未返回清理结果",
                };
                j.phase = None;
            }
            j.status
        };
        let _ = audit(&state.pool, node, &actor, "disk-benchmark.finish", outcome).await;
    });
    Ok((StatusCode::ACCEPTED, response(json!({"job":snapshot}))).into_response())
}

async fn cancel(
    State(state): State<OperationsState>,
    Path((node, id)): Path<(Uuid, Uuid)>,
    uri: Uri,
    headers: HeaderMap,
) -> Result<Response, OperationsError> {
    validate_origin(&headers, &uri)?;
    let target = target(&state, node)?;
    let saved = administrator(&state, &target, &headers)?;
    let missing = || OperationsError(StatusCode::NOT_FOUND, "测速任务已更换或不存在");
    let handle = state.benchmarks.last(node)?.ok_or_else(missing)?;
    if handle.lock().map_err(|_| OperationsError::busy())?.id != id {
        return Err(missing());
    }
    audit(
        &state.pool,
        node,
        &saved.username,
        "disk-benchmark.cancel",
        "requested",
    )
    .await?;
    let mut job = handle.lock().map_err(|_| OperationsError::busy())?;
    if job.active() {
        job.status = "cancelling";
        job.message = "正在停止测速并释放空间";
        job.stop.store(true, Ordering::Release);
    }
    Ok(response(json!({"job":&*job})))
}

#[derive(Deserialize)]
#[serde(tag = "event", rename_all = "lowercase")]
enum Event {
    Phase(Phase),
    Sample {
        #[serde(flatten)]
        step: Phase,
        mb_s: f64,
    },
    Done {
        reason: String,
        released: bool,
    },
}

fn protocol_error() -> OperationsError {
    OperationsError::ssh("测速引擎返回了无效结果")
}

fn accept(j: &mut Job, line: &[u8]) -> Result<bool, OperationsError> {
    match serde_json::from_slice::<Event>(line).map_err(|_| protocol_error())? {
        Event::Phase(p) if Some(p) == j.next() && j.phase.is_none() => {
            j.phase = Some(p);
            if j.status == "running" {
                j.message = "正在测速";
            }
        }
        Event::Sample { step, mb_s } if Some(step) == j.phase && mb_s.is_finite() && mb_s > 0.0 => {
            let pair = &mut j.results[usize::from(step.row)];
            let speed = match step.direction {
                Direction::Read => &mut pair.read,
                Direction::Write => &mut pair.write,
            };
            *speed = Some(speed.unwrap_or_default().max(mb_s));
            j.completed += 1;
            j.phase = None;
        }
        Event::Done { reason, released } => {
            let (status, message) = match reason.as_str() {
                "complete" if released && j.completed == j.total => ("complete", "测速完成"),
                "cancelled" if released => ("cancelled", "测速已取消"),
                "space" => ("failed", "剩余空间不足或超过文件系统配额"),
                "target" => ("failed", "挂载点已变化或不支持此卷"),
                "unsupported" => ("failed", "此文件系统不支持匿名测试文件"),
                "timeout" => ("failed", "测速已达到时限"),
                "busy" => ("failed", "节点上已有测速任务"),
                "cleanup" => ("failed", "节点仍在尝试清理临时文件"),
                "io" => ("failed", "无法分配临时文件或执行磁盘 I/O"),
                "engine" => ("failed", "DiskSpd 未能完成此项测试"),
                _ => return Err(protocol_error()),
            };
            j.phase = None;
            j.released = Some(released);
            j.status = status;
            j.message = message;
            return Ok(true);
        }
        _ => return Err(protocol_error()),
    }
    Ok(false)
}

fn execute(
    target: &Target,
    saved: ssh_vault::Saved,
    req: &Request,
    device: &str,
    bytes: &[u8],
    job: &Handle,
) -> Result<(), OperationsError> {
    let stop = job
        .lock()
        .map_err(|_| OperationsError::busy())?
        .stop
        .clone();
    let disconnected = || OperationsError::ssh("测速连接中断，未收到节点的空间释放确认");
    let session = ssh_transport::scan(target, &saved.auth(), &Cancellation::default())?;
    session.set_timeout(20_000);
    let mut ch = crate::network::ssh_channel(&session).map_err(|_| disconnected())?;
    ch.handle_extended_data(ExtendedData::Ignore)
        .map_err(|_| disconnected())?;
    let windows = target.platform.is_windows();
    let sudo = !windows && saved.username != "root";
    let command = if windows {
        windows_invocation(&target.pwsh_path, false)?
    } else {
        let prefix = if sudo {
            "/usr/bin/sudo -k -S -p '' "
        } else {
            ""
        };
        format!(
            "{prefix}/usr/bin/ionice -c 3 /usr/bin/python3 -I -c 'import base64;exec(compile(base64.b64decode(\"{}\"),\"disk-benchmark\",\"exec\"))'",
            STANDARD.encode(LINUX)
        )
    };
    ch.exec(&command).map_err(|_| disconnected())?;
    if sudo {
        let secret = if saved.sudo_password.is_empty() {
            &saved.password
        } else {
            &saved.sudo_password
        };
        ch.write_all(secret.as_bytes())
            .and_then(|()| ch.write_all(b"\n"))
            .map_err(|_| disconnected())?;
    }
    drop(saved);
    if windows {
        ch.write_all(STANDARD.encode(WINDOWS).as_bytes())
            .and_then(|()| ch.write_all(b"\n"))
            .map_err(|_| disconnected())?;
    }
    let mut cfg = serde_json::to_value(req).map_err(|_| protocol_error())?;
    cfg["device"] = json!(device);
    cfg["profiles"] = presets();
    cfg["engine"] = json!(STANDARD.encode(bytes));
    ch.write_all(b"EMB1 ")
        .and_then(|()| ch.write_all(cfg.to_string().as_bytes()))
        .and_then(|()| ch.write_all(b"\n"))
        .map_err(|_| disconnected())?;
    drop(cfg);
    session.set_blocking(false);
    let deadline = Instant::now() + Duration::from_secs(200);
    let mut cancelling = None;
    let mut eof_sent = false;
    let mut pending = Vec::new();
    let mut buf = [0_u8; 2048];
    loop {
        if stop.load(Ordering::Acquire) || Instant::now() >= deadline {
            let since = cancelling.get_or_insert_with(Instant::now);
            if !eof_sent {
                eof_sent = ch.send_eof().is_ok();
            }
            if since.elapsed() > Duration::from_secs(15) {
                return Err(disconnected());
            }
        }
        match ch.read(&mut buf) {
            Ok(0) if ch.eof() => return Err(disconnected()),
            Ok(n) => {
                pending.extend_from_slice(&buf[..n]);
                while let Some(pos) = pending.iter().position(|b| *b == b'\n') {
                    let done = accept(
                        &mut *job.lock().map_err(|_| OperationsError::busy())?,
                        &pending[..pos],
                    )?;
                    pending.drain(..=pos);
                    if done {
                        return Ok(());
                    }
                }
                if pending.len() > 2048 {
                    return Err(protocol_error());
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
            Err(_) => return Err(disconnected()),
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(row: Option<u8>, rounds: u8) -> Request {
        Request {
            mount: "/data".to_owned(),
            size_mib: 64,
            rounds,
            row,
        }
    }

    #[test]
    fn presets_rounds_and_cleanup_acknowledgement() {
        let profiles = presets();
        assert_eq!(profiles.as_array().unwrap().len(), 4);
        assert_eq!(
            profiles[2],
            json!({"kib":4,"queue":32,"threads":1,"random":true})
        );
        let mut job = Job::new(request(Some(2), 3));
        let done = br#"{"event":"done","reason":"complete","released":true}"#;
        assert!(accept(&mut job, done).is_err());
        while let Some(step) = job.next() {
            let mut event = serde_json::to_value(step).unwrap();
            event["event"] = json!("phase");
            assert!(!accept(&mut job, &serde_json::to_vec(&event).unwrap()).unwrap());
            event["event"] = json!("sample");
            event["mb_s"] = json!([3.0, 9.0, 5.0][usize::from(step.round) - 1]);
            assert!(!accept(&mut job, &serde_json::to_vec(&event).unwrap()).unwrap());
        }
        assert_eq!(
            (job.results[2].read, job.results[2].write),
            (Some(9.0), Some(9.0))
        );
        assert_eq!(job.results[0].read, None);
        assert!(accept(&mut job, done).unwrap());
        assert_eq!((job.status, job.released), ("complete", Some(true)));
    }

    #[test]
    fn isolated_jobs_keep_node_busy_until_cleanup_and_limit_parallel_io() {
        let jobs = Jobs::default();
        let node = Uuid::new_v4();
        let job = jobs.admit(node, request(None, 1)).unwrap();
        job.lock().unwrap().status = "cancelling";
        assert!(jobs.admit(node, request(None, 1)).is_err());
        assert!(jobs.admit(Uuid::new_v4(), request(Some(0), 1)).is_ok());
        assert!(jobs.admit(Uuid::new_v4(), request(None, 1)).is_err());
        accept(
            &mut job.lock().unwrap(),
            br#"{"event":"done","reason":"cancelled","released":true}"#,
        )
        .unwrap();
        assert!(jobs.admit(node, request(None, 1)).is_ok());
        assert!(validate(&request(Some(4), 1)).is_err());
        assert!(validate(&request(None, 4)).is_err());
    }
}
