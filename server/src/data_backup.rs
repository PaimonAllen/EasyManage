//! Authenticated, controller-owned backup jobs. File data stays on the nodes.
use super::*;
use axum::extract::Request;
use axum::http::{HeaderValue, header};
use axum::middleware::Next;
use chrono::{DateTime, Utc};
use sqlx::types::Json as DbJson;

#[path = "data_backup/node.rs"]
mod node;
#[path = "data_backup/report.rs"]
mod report;
#[path = "data_backup/worker.rs"]
mod worker;

type JobResult<T> = Result<T, JobError>;
type ApiResult<T> = Result<T, OperationsError>;
const COOKIE: &str = "__Host-easymanage-backup";
const COLUMNS: &str = "id, mode, status, left_node, right_node, left_path, right_path, progress,
    summary, snapshots, report_available, message, created_at, updated_at, finished_at";

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Mode {
    Quick,
    Compare,
    Incremental,
    Mirror,
}

impl Mode {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Quick => "quick",
            Self::Compare => "compare",
            Self::Incremental => "incremental",
            Self::Mirror => "mirror",
        }
    }

    fn from_database(mode: &str) -> ApiResult<Self> {
        match mode {
            "quick" => Ok(Self::Quick),
            "compare" => Ok(Self::Compare),
            "incremental" => Ok(Self::Incremental),
            "mirror" => Ok(Self::Mirror),
            _ => Err(OperationsError::registry()),
        }
    }

    const fn is_sync(self) -> bool {
        matches!(self, Self::Incremental | Self::Mirror)
    }

    const fn report_limit(self) -> i64 {
        if matches!(self, Self::Compare) { 3 } else { 1 }
    }
}

struct Endpoint {
    target: Target,
    path: String,
    auth: ssh_transport::Auth,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EndpointRequest {
    node_id: Uuid,
    path: String,
    auth: Credentials,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Start {
    left: EndpointRequest,
    right: EndpointRequest,
    mode: Mode,
    #[serde(default)]
    confirmed: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Resume {
    left_auth: Credentials,
    right_auth: Credentials,
    #[serde(default)]
    confirmed: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Discard {
    right_auth: Credentials,
    confirmed: bool,
}

#[derive(Serialize, sqlx::FromRow)]
struct Job {
    id: Uuid,
    mode: String,
    status: String,
    left_node: Uuid,
    right_node: Uuid,
    left_path: String,
    right_path: String,
    progress: serde_json::Value,
    summary: Option<serde_json::Value>,
    snapshots: serde_json::Value,
    report_available: bool,
    message: Option<String>,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
    finished_at: Option<DateTime<Utc>>,
}

#[derive(Clone, PartialEq, Eq, Serialize)]
struct Progress {
    phase: &'static str,
    attempt: usize,
    left_entries: usize,
    right_entries: usize,
    left_checked_bytes: u64,
    right_checked_bytes: u64,
    files: usize,
    processed_files: usize,
    unchanged_files: usize,
    total_bytes: u64,
    sent_bytes: u64,
    reused_bytes: u64,
    resumed_bytes: u64,
    apply_entries: usize,
    applied_entries: usize,
}

impl Default for Progress {
    fn default() -> Self {
        Self {
            phase: "connecting",
            attempt: 1,
            left_entries: 0,
            right_entries: 0,
            left_checked_bytes: 0,
            right_checked_bytes: 0,
            files: 0,
            processed_files: 0,
            unchanged_files: 0,
            total_bytes: 0,
            sent_bytes: 0,
            reused_bytes: 0,
            resumed_bytes: 0,
            apply_entries: 0,
            applied_entries: 0,
        }
    }
}

#[derive(Default)]
struct TaskProgress(Mutex<Progress>);

impl TaskProgress {
    fn edit(&self, update: impl FnOnce(&mut Progress)) {
        update(&mut self.0.lock().unwrap_or_else(|error| error.into_inner()));
    }

    fn replace(&self, progress: Progress) {
        self.edit(|value| *value = progress);
    }

    fn snapshot(&self) -> Progress {
        self.0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
    }
}

#[derive(Default)]
struct Controls {
    left: Cancellation,
    right: Cancellation,
    progress: TaskProgress,
}

impl Controls {
    fn cancel(&self) {
        self.left.cancel();
        self.right.cancel();
    }

    fn cancelled(&self) -> bool {
        self.left.is_cancelled() || self.right.is_cancelled()
    }

    fn check(&self) -> JobResult<()> {
        if self.cancelled() {
            return Err(JobError {
                message: "任务已暂停，可从已校验的数据块继续".into(),
                retry: false,
            });
        }
        Ok(())
    }
}

struct JobError {
    message: String,
    retry: bool,
}

impl JobError {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            retry: false,
        }
    }

    fn connection(side: &str) -> Self {
        Self {
            message: format!(
                "{side} SSH 备份通道已中断，请检查节点连接及 Python 3、nice 和 ionice"
            ),
            retry: true,
        }
    }

    fn protocol(side: &str) -> Self {
        Self::new(format!("{side}节点备份进程返回了无效数据"))
    }

    fn ssh(side: &str, error: &OperationsError) -> Self {
        Self {
            message: format!("{side}：{}", error.1),
            retry: error.0 == StatusCode::BAD_GATEWAY,
        }
    }
}

#[derive(Default)]
pub(super) struct Tasks {
    active: Mutex<Option<(Uuid, Arc<Controls>)>>,
    recovered: tokio::sync::OnceCell<()>,
    stopping: AtomicBool,
}

struct Slot {
    tasks: Arc<Tasks>,
    id: Uuid,
    controls: Arc<Controls>,
}

impl Drop for Slot {
    fn drop(&mut self) {
        if let Ok(mut active) = self.tasks.active.lock()
            && active.as_ref().is_some_and(|(id, _)| *id == self.id)
        {
            *active = None;
        }
    }
}

impl Tasks {
    pub(super) fn watch_shutdown(self: Arc<Self>) {
        tokio::spawn(async move {
            crate::shutdown_signal().await;
            self.stopping.store(true, Ordering::Release);
            if let Ok(active) = self.active.lock()
                && let Some((_, controls)) = active.as_ref()
            {
                controls.cancel();
            }
        });
    }

    fn claim(self: &Arc<Self>, id: Uuid) -> ApiResult<Slot> {
        let mut active = self.active.lock().map_err(|_| OperationsError::busy())?;
        if active.is_some() || self.stopping.load(Ordering::Acquire) {
            return Err(OperationsError(
                StatusCode::CONFLICT,
                "当前已有备份任务运行，请等待完成后重试",
            ));
        }
        let controls = Arc::<Controls>::default();
        *active = Some((id, Arc::clone(&controls)));
        Ok(Slot {
            tasks: Arc::clone(self),
            id,
            controls,
        })
    }
}

pub(super) fn router() -> Router<OperationsState> {
    Router::new()
        .route("/api/v1/data-backup/session", post(session))
        .route("/api/v1/data-backup/access/{node}", get(access))
        .route("/api/v1/data-backup/jobs", get(list).post(start))
        .route(
            "/api/v1/data-backup/jobs/{id}/report/{page}",
            get(report_page),
        )
        .route("/api/v1/data-backup/jobs/{id}/resume", post(resume))
        .route("/api/v1/data-backup/jobs/{id}/pause", post(pause))
        .route("/api/v1/data-backup/jobs/{id}/discard", post(discard))
        .layer(DefaultBodyLimit::max(40 * 1024))
        .layer(axum::middleware::from_fn(no_store))
}

async fn no_store(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn cookie(headers: &HeaderMap) -> Option<&str> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .filter_map(|part| part.trim().split_once('='))
        .find_map(|(name, secret)| (name == COOKIE && node::valid_digest(secret)).then_some(secret))
}

fn owner(headers: &HeaderMap) -> ApiResult<String> {
    cookie(headers)
        .map(|secret| hex::encode(Sha256::digest(secret.as_bytes())))
        .ok_or(OperationsError(
            StatusCode::UNAUTHORIZED,
            "请重新打开数据备份页面以建立任务会话",
        ))
}

async fn session(headers: HeaderMap, uri: Uri) -> ApiResult<Response> {
    validate_origin(&headers, &uri)?;
    let mut response = StatusCode::NO_CONTENT.into_response();
    if cookie(&headers).is_none() {
        let secret = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        let value = format!(
            "{COOKIE}={secret}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=31536000"
        );
        response.headers_mut().insert(
            header::SET_COOKIE,
            value.parse().map_err(|_| OperationsError::registry())?,
        );
    }
    Ok(response)
}

fn database_error(error: sqlx::Error) -> OperationsError {
    tracing::warn!(code=?error.as_database_error().and_then(|error| error.code()), "backup database operation failed");
    OperationsError(
        StatusCode::SERVICE_UNAVAILABLE,
        "备份任务记录暂不可用，请稍后重试",
    )
}

async fn recovered(state: &OperationsState) -> ApiResult<()> {
    state
        .backup
        .recovered
        .get_or_try_init(|| async {
            sqlx::query(
                "UPDATE data_backup_jobs SET status='interrupted',
            message='控制端已重启，请重新授权并继续任务', updated_at=now(), finished_at=now()
            WHERE status='running'",
            )
            .execute(&state.pool)
            .await
            .map_err(database_error)?;
            Ok(())
        })
        .await
        .copied()
}

fn trusted_target(state: &OperationsState, id: Uuid) -> ApiResult<Target> {
    let target = load_targets(&state.registry)?
        .into_iter()
        .find(|target| target.node_id == id)
        .ok_or(OperationsError(
            StatusCode::NOT_FOUND,
            "节点未配置可信 SSH 运维目标",
        ))?;
    if target.platform != HostPlatform::Linux {
        return Err(OperationsError(
            StatusCode::NOT_IMPLEMENTED,
            "数据备份当前支持 Linux 节点",
        ));
    }
    Ok(target)
}

fn saved_auth(
    state: &OperationsState,
    target: &Target,
    headers: &HeaderMap,
) -> Option<ssh_transport::Auth> {
    if let Ok(saved) = ssh_vault::load(&state.registry, target)
        && ssh_vault::authorized(&saved, target, headers)
    {
        return Some(saved.auth());
    }
    ssh_vault::load_admin(&state.registry, target, headers)
        .ok()
        .map(|saved| saved.auth())
}

async fn access(
    State(state): State<OperationsState>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
) -> ApiResult<Json<serde_json::Value>> {
    owner(&headers)?;
    let target = trusted_target(&state, id)?;
    Ok(Json(
        json!({"saved": saved_auth(&state, &target, &headers).is_some()}),
    ))
}

fn clean_root(path: &str) -> ApiResult<String> {
    let invalid =
        || OperationsError::bad_request("请输入已存在的 Linux 绝对目录，目录不能是 / 或含有 ..");
    if path.len() > 4096 || path.contains('\0') {
        return Err(invalid());
    }
    let mut result = PathBuf::new();
    for component in FsPath::new(path).components() {
        match component {
            Component::RootDir | Component::Normal(_) => result.push(component.as_os_str()),
            Component::CurDir => {}
            _ => return Err(invalid()),
        }
    }
    if !result.is_absolute() || result.parent().is_none() {
        return Err(invalid());
    }
    result.into_os_string().into_string().map_err(|_| invalid())
}

fn endpoint(
    state: &OperationsState,
    headers: &HeaderMap,
    request: EndpointRequest,
) -> ApiResult<Endpoint> {
    let target = trusted_target(state, request.node_id)?;
    let path = clean_root(&request.path)?;
    let auth = if request.auth.use_saved {
        if !request.auth.username.is_empty()
            || !request.auth.password.is_empty()
            || !request.auth.private_key.is_empty()
            || !request.auth.passphrase.is_empty()
            || !request.auth.sudo_password.is_empty()
        {
            return Err(OperationsError::bad_request("请只选择一种 SSH 凭据来源"));
        }
        saved_auth(state, &target, headers).ok_or(OperationsError(
            StatusCode::UNAUTHORIZED,
            "当前浏览器未获节点保存的 SSH 凭据授权，请输入节点凭据",
        ))?
    } else {
        validate_credentials(&request.auth)
            .map_err(|_| OperationsError::bad_request("SSH 用户名、密码或私钥格式不正确"))?;
        ssh_transport::Auth {
            username: request.auth.username,
            password: request.auth.password,
            key: request.auth.private_key,
            passphrase: request.auth.passphrase,
        }
    };
    Ok(Endpoint { target, path, auth })
}

fn confirm(mode: Mode, confirmed: bool, right: &Endpoint) -> ApiResult<()> {
    if mode.is_sync() {
        if !confirmed {
            return Err(OperationsError::bad_request(
                "请确认以左侧为准同步并归档右侧多余及旧版本",
            ));
        }
        if FsPath::new(&right.path)
            .components()
            .any(|component| component.as_os_str() == ".easymanage-backup")
        {
            return Err(OperationsError::bad_request("备份状态目录不能作为同步目标"));
        }
    }
    Ok(())
}

fn leases(
    state: &OperationsState,
    left: Option<&Endpoint>,
    right: &Endpoint,
) -> ApiResult<Vec<Lease>> {
    let mut leases = vec![acquire_node_lease(
        &state.limits,
        right.target.node_id,
        false,
        true,
    )?];
    if let Some(left) = left
        && left.target.node_id != right.target.node_id
    {
        leases.push(acquire_node_lease(
            &state.limits,
            left.target.node_id,
            false,
            true,
        )?);
    }
    Ok(leases)
}

async fn list(
    State(state): State<OperationsState>,
    headers: HeaderMap,
) -> ApiResult<Json<Vec<Job>>> {
    let owner = owner(&headers)?;
    recovered(&state).await?;
    let query = format!(
        "SELECT {COLUMNS} FROM data_backup_jobs WHERE owner_hash=$1
        ORDER BY (status='running') DESC, created_at DESC LIMIT 100"
    );
    let jobs = sqlx::query_as::<_, Job>(&query)
        .bind(&owner)
        .fetch_all(&state.pool)
        .await
        .map_err(database_error)?;
    Ok(Json(jobs))
}

async fn load_job(state: &OperationsState, owner: &str, id: Uuid) -> ApiResult<Job> {
    let query = format!("SELECT {COLUMNS} FROM data_backup_jobs WHERE owner_hash=$1 AND id=$2");
    sqlx::query_as::<_, Job>(&query)
        .bind(owner)
        .bind(id)
        .fetch_optional(&state.pool)
        .await
        .map_err(database_error)?
        .ok_or(OperationsError(
            StatusCode::NOT_FOUND,
            "找不到当前浏览器的备份任务",
        ))
}

async fn report_page(
    State(state): State<OperationsState>,
    Path((id, page)): Path<(Uuid, i32)>,
    headers: HeaderMap,
) -> ApiResult<Json<serde_json::Value>> {
    let owner = owner(&headers)?;
    let rows = sqlx::query_scalar::<_, serde_json::Value>(
        "SELECT p.entries FROM data_backup_report_pages p JOIN data_backup_jobs j ON j.id=p.job_id
        WHERE j.owner_hash=$1 AND j.id=$2 AND p.page=$3 AND j.report_available",
    )
    .bind(owner)
    .bind(id)
    .bind(page)
    .fetch_optional(&state.pool)
    .await
    .map_err(database_error)?
    .ok_or(OperationsError(
        StatusCode::NOT_FOUND,
        "该对比页已过期或不存在",
    ))?;
    Ok(Json(rows))
}

async fn start(
    State(state): State<OperationsState>,
    headers: HeaderMap,
    uri: Uri,
    Json(request): Json<Start>,
) -> ApiResult<Json<serde_json::Value>> {
    validate_origin(&headers, &uri)?;
    let owner = owner(&headers)?;
    recovered(&state).await?;
    let left = endpoint(&state, &headers, request.left)?;
    let right = endpoint(&state, &headers, request.right)?;
    confirm(request.mode, request.confirmed, &right)?;
    let id = Uuid::new_v4();
    let slot = state.backup.claim(id)?;
    let leases = leases(&state, Some(&left), &right)?;
    accept_job(async move {
        if request.mode.is_sync() {
            audit(
                &state.pool,
                right.target.node_id,
                &right.auth.username,
                "data_backup.sync",
                "requested",
            )
            .await?;
        }
        sqlx::query(
            "INSERT INTO data_backup_jobs (id, owner_hash, mode, status,
        left_node, right_node, left_path, right_path, progress)
        VALUES ($1,$2,$3,'running',$4,$5,$6,$7,$8)",
        )
        .bind(id)
        .bind(owner)
        .bind(request.mode.as_str())
        .bind(left.target.node_id)
        .bind(right.target.node_id)
        .bind(&left.path)
        .bind(&right.path)
        .bind(DbJson(Progress::default()))
        .execute(&state.pool)
        .await
        .map_err(database_error)?;
        launch(state, slot, request.mode, Some(left), right, leases);
        Ok(id)
    })
    .await
}

async fn pause(
    State(state): State<OperationsState>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
    uri: Uri,
) -> ApiResult<StatusCode> {
    validate_origin(&headers, &uri)?;
    let owner = owner(&headers)?;
    recovered(&state).await?;
    let job = load_job(&state, &owner, id).await?;
    let active = state
        .backup
        .active
        .lock()
        .map_err(|_| OperationsError::busy())?;
    if job.status == "running"
        && let Some((active_id, controls)) = active.as_ref()
        && *active_id == id
    {
        controls.cancel();
        return Ok(StatusCode::ACCEPTED);
    }
    Err(OperationsError(
        StatusCode::CONFLICT,
        "该任务已结束或正在保存结果",
    ))
}

fn can_continue(job: &Job) -> ApiResult<()> {
    if matches!(job.status.as_str(), "interrupted" | "failed") {
        Ok(())
    } else {
        Err(OperationsError(
            StatusCode::CONFLICT,
            "只能继续或结束已中断的任务",
        ))
    }
}

async fn resume(
    State(state): State<OperationsState>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
    uri: Uri,
    Json(request): Json<Resume>,
) -> ApiResult<Json<serde_json::Value>> {
    validate_origin(&headers, &uri)?;
    let owner = owner(&headers)?;
    recovered(&state).await?;
    let job = load_job(&state, &owner, id).await?;
    can_continue(&job)?;
    let mode = Mode::from_database(&job.mode)?;
    let left = endpoint(
        &state,
        &headers,
        EndpointRequest {
            node_id: job.left_node,
            path: job.left_path,
            auth: request.left_auth,
        },
    )?;
    let right = endpoint(
        &state,
        &headers,
        EndpointRequest {
            node_id: job.right_node,
            path: job.right_path,
            auth: request.right_auth,
        },
    )?;
    confirm(mode, request.confirmed, &right)?;
    continue_job(state, id, mode, Some(left), right).await
}

async fn discard(
    State(state): State<OperationsState>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
    uri: Uri,
    Json(request): Json<Discard>,
) -> ApiResult<Json<serde_json::Value>> {
    validate_origin(&headers, &uri)?;
    let owner = owner(&headers)?;
    recovered(&state).await?;
    let job = load_job(&state, &owner, id).await?;
    can_continue(&job)?;
    let mode = Mode::from_database(&job.mode)?;
    if !mode.is_sync() {
        return Err(OperationsError::bad_request("该任务没有待清理的传输断点"));
    }
    let right = endpoint(
        &state,
        &headers,
        EndpointRequest {
            node_id: job.right_node,
            path: job.right_path,
            auth: request.right_auth,
        },
    )?;
    confirm(mode, request.confirmed, &right)?;
    continue_job(state, id, mode, None, right).await
}

async fn continue_job(
    state: OperationsState,
    id: Uuid,
    mode: Mode,
    left: Option<Endpoint>,
    right: Endpoint,
) -> ApiResult<Json<serde_json::Value>> {
    let slot = state.backup.claim(id)?;
    let leases = leases(&state, left.as_ref(), &right)?;
    accept_job(async move {
    if mode.is_sync() {
        let action = if left.is_some() {
            "data_backup.resume"
        } else {
            "data_backup.discard"
        };
        audit(
            &state.pool,
            right.target.node_id,
            &right.auth.username,
            action,
            "requested",
        )
        .await?;
    }
    let modified = sqlx::query("UPDATE data_backup_jobs SET status='running', message=NULL,
        progress=$2, updated_at=now(), finished_at=NULL WHERE id=$1 AND status IN ('interrupted','failed')")
        .bind(id).bind(DbJson(Progress::default())).execute(&state.pool).await.map_err(database_error)?;
    if modified.rows_affected() != 1 {
        return Err(OperationsError(
            StatusCode::CONFLICT,
            "任务状态已变化，请刷新后重试",
        ));
    }
    launch(state, slot, mode, left, right, leases);
        Ok(id)
    }).await
}

// Detach registration as well as execution so a closed HTTP request cannot
// abandon a committed running job before its worker is launched.
async fn accept_job(
    pending: impl Future<Output = ApiResult<Uuid>> + Send + 'static,
) -> ApiResult<Json<serde_json::Value>> {
    let id = tokio::spawn(pending)
        .await
        .map_err(|_| OperationsError::registry())??;
    Ok(Json(json!({"id": id})))
}

fn launch(
    state: OperationsState,
    slot: Slot,
    mode: Mode,
    left: Option<Endpoint>,
    right: Endpoint,
    leases: Vec<Lease>,
) {
    let id = slot.id;
    let work = worker::Work {
        id,
        mode,
        left,
        right,
        controls: Arc::clone(&slot.controls),
    };
    let mut worker = tokio::task::spawn_blocking(move || {
        let _leases = leases;
        work.run()
    });
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(2));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut previous = Progress::default();
        let result = loop {
            tokio::select! {
                result = &mut worker => break result.unwrap_or_else(|_| Err(JobError::new("后台任务已中断，可以重新授权后继续"))),
                _ = tick.tick() => {
                    let progress = slot.controls.progress.snapshot();
                    if progress != previous
                        && sqlx::query("UPDATE data_backup_jobs SET progress=$2, updated_at=now() WHERE id=$1 AND status='running'")
                            .bind(id).bind(DbJson(&progress)).execute(&state.pool).await.is_ok()
                    {
                        previous = progress;
                    }
                }
            }
        };
        let progress = slot.controls.progress.snapshot();
        loop {
            if let Err(error) = persist(
                &state.pool,
                id,
                mode,
                &progress,
                &result,
                slot.controls.cancelled(),
            )
            .await
            {
                database_error(error);
                if slot.tasks.stopping.load(Ordering::Acquire) {
                    break;
                }
                tokio::time::sleep(Duration::from_secs(5)).await;
            } else {
                break;
            }
        }
    });
}

async fn persist(
    pool: &PgPool,
    id: Uuid,
    mode: Mode,
    progress: &Progress,
    result: &JobResult<worker::Outcome>,
    cancelled: bool,
) -> Result<(), sqlx::Error> {
    match result {
        Ok(worker::Outcome::Compared(report)) => {
            store_report(pool, id, mode, progress, report).await?
        }
        Ok(worker::Outcome::Synced(snapshots) | worker::Outcome::Discarded(snapshots)) => {
            let status = if matches!(result, Ok(worker::Outcome::Discarded(_))) {
                "discarded"
            } else {
                "completed"
            };
            sqlx::query(
                "UPDATE data_backup_jobs SET status=$2, progress=$3, snapshots=$4,
                updated_at=now(), finished_at=now() WHERE id=$1",
            )
            .bind(id)
            .bind(status)
            .bind(DbJson(progress))
            .bind(DbJson(snapshots))
            .execute(pool)
            .await?;
        }
        Err(error) => {
            let (status, message) = if cancelled {
                ("interrupted", "任务已暂停，可重新授权后继续")
            } else if error.retry {
                ("interrupted", error.message.as_str())
            } else {
                ("failed", error.message.as_str())
            };
            sqlx::query(
                "UPDATE data_backup_jobs SET status=$2, progress=$3, message=$4,
                updated_at=now(), finished_at=now() WHERE id=$1",
            )
            .bind(id)
            .bind(status)
            .bind(DbJson(progress))
            .bind(message)
            .execute(pool)
            .await?;
        }
    }
    Ok(())
}

async fn store_report(
    pool: &PgPool,
    id: Uuid,
    mode: Mode,
    progress: &Progress,
    report: &report::Report,
) -> Result<(), sqlx::Error> {
    let mut transaction = pool.begin().await?;
    for (page, entries) in report.differences.chunks(report::PAGE_SIZE).enumerate() {
        sqlx::query(
            "INSERT INTO data_backup_report_pages (job_id, page, entries) VALUES ($1,$2,$3)
            ON CONFLICT (job_id,page) DO UPDATE SET entries=EXCLUDED.entries",
        )
        .bind(id)
        .bind(i32::try_from(page).expect("bounded manifest"))
        .bind(DbJson(entries))
        .execute(&mut *transaction)
        .await?;
    }
    sqlx::query(
        "UPDATE data_backup_jobs SET status='completed', progress=$2, summary=$3,
        report_available=TRUE, updated_at=now(), finished_at=clock_timestamp() WHERE id=$1",
    )
    .bind(id)
    .bind(DbJson(progress))
    .bind(DbJson(&report.summary))
    .execute(&mut *transaction)
    .await?;
    sqlx::query("WITH expired AS (
        SELECT old.id FROM data_backup_jobs old JOIN data_backup_jobs current
            ON old.left_node=current.left_node AND old.right_node=current.right_node
            AND old.left_path=current.left_path AND old.right_path=current.right_path AND old.mode=current.mode
        WHERE current.id=$1 AND old.report_available
        ORDER BY old.finished_at DESC, old.id DESC OFFSET $2
    ), removed AS (
        DELETE FROM data_backup_report_pages WHERE job_id IN (SELECT id FROM expired)
    )
    UPDATE data_backup_jobs SET report_available=FALSE, summary=NULL WHERE id IN (SELECT id FROM expired)")
        .bind(id).bind(mode.report_limit()).execute(&mut *transaction).await?;
    transaction.commit().await
}
