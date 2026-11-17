//! Browser file transfer. PostgreSQL stores metadata only; payload is opaque RAM cache.
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, Query, State},
    http::{HeaderMap, StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use chrono::{DateTime, Utc};
use futures_util::TryStreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::{PgPool, Row};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::{Semaphore, mpsc};
use unicode_normalization::UnicodeNormalization;
use uuid::Uuid;
#[path = "super_transfer/cache.rs"]
mod cache;
#[path = "super_transfer/socket.rs"]
mod socket;
const MAX_ENTRIES: i64 = 200_000;
const MAX_MANIFEST: i64 = 64 * 1024 * 1024;
const GLOBAL_MANIFEST: i64 = 128 * 1024 * 1024;
const MAX_BYTES: i64 = 9_007_199_254_740_991;
const BLOCK: usize = 8 * 1024 * 1024;
const TASK_CACHE: usize = 512 * 1024 * 1024;
const GLOBAL_CACHE: usize = 8 * 1024 * 1024 * 1024;
type Result<T> = std::result::Result<T, Error>;
struct Error(StatusCode, &'static str);
impl IntoResponse for Error {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"message":self.1}))).into_response()
    }
}
fn fail(code: StatusCode, text: &'static str) -> Error {
    Error(code, text)
}
fn db(_: sqlx::Error) -> Error {
    fail(
        StatusCode::SERVICE_UNAVAILABLE,
        "传输元数据暂不可用，请稍后重试",
    )
}
fn bad(text: &'static str) -> Error {
    fail(StatusCode::BAD_REQUEST, text)
}
fn busy() -> Error {
    fail(StatusCode::TOO_MANY_REQUESTS, "传输请求较多，请稍后重试")
}
fn origin(headers: &HeaderMap, uri: &Uri) -> Result<()> {
    crate::operations::validate_origin(headers, uri)
        .map_err(|_| fail(StatusCode::FORBIDDEN, "请从当前 HTTPS 平台页面操作"))
}
fn hex_hash(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}
fn valid_hash(hash: &str) -> bool {
    hash.len() == 64
        && hash
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}
fn new_token() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}
fn same(a: &str, b: &str) -> bool {
    crate::api::constant_time_equal(a, b)
}
fn bearer(headers: &HeaderMap) -> Result<&str> {
    headers
        .get("authorization")
        .and_then(|h| h.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .filter(|s| s.len() == 64)
        .ok_or(fail(
            StatusCode::UNAUTHORIZED,
            "只有任务发起浏览器可以修改此任务",
        ))
}
#[derive(Clone)]
struct TransferState {
    pool: PgPool,
    shared: Arc<Shared>,
}
struct Shared {
    rooms: Mutex<HashMap<Uuid, socket::Room>>,
    sockets: Arc<Semaphore>,
    attempts: Mutex<VecDeque<Instant>>,
    cache: Mutex<cache::Cache>,
}
impl Shared {
    fn new() -> Self {
        Self {
            rooms: Mutex::new(HashMap::new()),
            sockets: Arc::new(Semaphore::new(64)),
            attempts: Mutex::new(VecDeque::new()),
            cache: Mutex::new(cache::Cache::default()),
        }
    }
}
#[derive(Clone, Serialize, sqlx::FromRow)]
struct Task {
    id: Uuid,
    title: String,
    sender_label: String,
    #[serde(skip_serializing)]
    owner_hash: String,
    key_commitment: String,
    status: String,
    file_count: i64,
    directory_count: i64,
    total_bytes: i64,
    entry_count: i64,
    manifest_sha256: Option<String>,
    manifest_bytes: i64,
    scan_progress: Value,
    created_at: DateTime<Utc>,
    published_at: Option<DateTime<Utc>>,
    expires_at: DateTime<Utc>,
}
impl Task {
    fn public(&self, state: &TransferState) -> Value {
        let mut v = serde_json::to_value(self).unwrap();
        let (online, count) = state
            .shared
            .rooms
            .lock()
            .ok()
            .and_then(|rooms| {
                rooms.get(&self.id).map(|r| {
                    (
                        r.sender.is_some(),
                        r.peers.values().filter(|p| p.tx.is_some()).count(),
                    )
                })
            })
            .unwrap_or_default();
        v["sender_online"] = json!(online);
        v["receivers"] = json!(count);
        v["cache_bytes"] = json!(
            state
                .shared
                .cache
                .lock()
                .map(|c| c.bytes(self.id))
                .unwrap_or(0)
        );
        v["cache_limit"] = json!(TASK_CACHE);
        v
    }
}
async fn task(state: &TransferState, id: Uuid) -> Result<Task> {
    sqlx::query_as::<_, Task>("SELECT * FROM super_transfer_tasks WHERE id=$1 AND expires_at>NOW()")
        .bind(id)
        .fetch_optional(&state.pool)
        .await
        .map_err(db)?
        .ok_or(fail(StatusCode::NOT_FOUND, "任务不存在或已超过 7 天保留期"))
}
fn owner(t: &Task, headers: &HeaderMap) -> Result<()> {
    if same(&t.owner_hash, &hex_hash(bearer(headers)?.as_bytes())) {
        Ok(())
    } else {
        Err(fail(StatusCode::UNAUTHORIZED, "当前浏览器不是任务发起方"))
    }
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct Entry {
    index: u32,
    path: String,
    kind: String,
    size: i64,
    sha256: Option<String>,
}
impl Entry {
    fn normalize(&mut self) -> Result<()> {
        self.path = self.path.nfc().collect();
        if self.path.is_empty()
            || self.path.len() > 4096
            || self.path.starts_with('/')
            || self.path.contains('\\')
            || self.path.contains(':')
            || self.path.chars().any(char::is_control)
            || self.path.split('/').count() > 64
            || self
                .path
                .split('/')
                .any(|p| p.is_empty() || matches!(p, "." | "..") || p.len() > 255)
            || self.index as i64 >= MAX_ENTRIES
            || !(0..=MAX_BYTES).contains(&self.size)
            || !matches!(self.kind.as_str(), "file" | "directory")
            || (self.kind == "directory" && (self.size != 0 || self.sha256.is_some()))
            || (self.kind == "file" && !self.sha256.as_deref().is_some_and(valid_hash))
        {
            return Err(bad("文件清单包含不安全路径、重复索引或无效 SHA-256 / 大小"));
        }
        Ok(())
    }
    fn line(&self) -> String {
        format!(
            "{}\n",
            json!([self.index, self.path, self.kind, self.size, self.sha256])
        )
    }
}
pub fn router(pool: PgPool, ready: crate::database::Initialized) -> Router {
    let state = TransferState {
        pool,
        shared: Arc::new(Shared::new()),
    };
    let cleanup = state.clone();
    tokio::spawn(async move {
        crate::database::wait_for_initialization(&ready).await;
        let mut interval = tokio::time::interval(Duration::from_secs(60));
        loop {
            interval.tick().await;
            let _ = sqlx::query("DELETE FROM super_transfer_tasks WHERE expires_at<=NOW()")
                .execute(&cleanup.pool)
                .await;
            let now = Utc::now();
            if let Ok(mut rooms) = cleanup.shared.rooms.lock() {
                rooms.retain(|_, r| {
                    r.expires > now
                        && (r.sender.is_some()
                            || r.peers.values().any(|p| p.tx.is_some())
                            || r.peers
                                .values()
                                .any(|p| p.issued.elapsed() < Duration::from_secs(300)))
                });
            }
            if let Ok(mut cache) = cleanup.shared.cache.lock() {
                cache.reap(now);
            }
        }
    });
    Router::new()
        .route("/api/v1/super-transfer/tasks", get(list).post(create))
        .route("/api/v1/super-transfer/tasks/{id}", get(detail))
        .route(
            "/api/v1/super-transfer/tasks/{id}/entries",
            get(entries).post(append),
        )
        .route("/api/v1/super-transfer/tasks/{id}/publish", post(publish))
        .route("/api/v1/super-transfer/tasks/{id}/progress", post(progress))
        .route("/api/v1/super-transfer/tasks/{id}/close", post(close))
        .route(
            "/api/v1/super-transfer/tasks/{id}/receive",
            post(socket::receive),
        )
        .route(
            "/api/v1/super-transfer/tasks/{id}/socket",
            get(socket::upgrade),
        )
        .route(
            "/api/v1/super-transfer/tasks/{id}/cache/{file}/{block}",
            get(cache::get),
        )
        .layer(DefaultBodyLimit::max(1024 * 1024))
        .layer(axum::middleware::from_fn(
            |request: axum::extract::Request, next: axum::middleware::Next| async move {
                let mut response = next.run(request).await;
                response.headers_mut().insert(
                    axum::http::header::CACHE_CONTROL,
                    axum::http::HeaderValue::from_static("no-store"),
                );
                response
            },
        ))
        .with_state(state)
}
#[derive(Deserialize, Default)]
struct Page {
    #[serde(default)]
    offset: u32,
}
async fn list(State(state): State<TransferState>, Query(page): Query<Page>) -> Result<Json<Value>> {
    if page.offset > 5000 {
        return Err(bad("任务分页范围无效"));
    }
    let rows=sqlx::query_as::<_,Task>("SELECT * FROM super_transfer_tasks WHERE expires_at>NOW() ORDER BY created_at DESC,id DESC LIMIT 100 OFFSET $1").bind(page.offset as i64).fetch_all(&state.pool).await.map_err(db)?;
    Ok(Json(
        json!({"tasks":rows.iter().map(|t|t.public(&state)).collect::<Vec<_>>(),"limits":{"retention_days":7,"cache_bytes":TASK_CACHE,"cache_storage":"memory","block_bytes":BLOCK,"max_entries":MAX_ENTRIES,"max_manifest_bytes":MAX_MANIFEST,"max_receivers":4},"offset":page.offset,"has_more":rows.len()==100}),
    ))
}
async fn detail(State(state): State<TransferState>, Path(id): Path<Uuid>) -> Result<Json<Value>> {
    Ok(Json(task(&state, id).await?.public(&state)))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewTask {
    title: String,
    sender_label: String,
    key_commitment: String,
}
async fn create(
    State(state): State<TransferState>,
    uri: Uri,
    headers: HeaderMap,
    Json(input): Json<NewTask>,
) -> Result<Json<Value>> {
    origin(&headers, &uri)?;
    if input.title.trim().is_empty()
        || input.title.len() > 360
        || input.title.chars().count() > 120
        || input.title.chars().any(char::is_control)
        || input.sender_label.trim().is_empty()
        || input.sender_label.len() > 192
        || input.sender_label.chars().count() > 64
        || input.sender_label.chars().any(char::is_control)
        || !valid_hash(&input.key_commitment)
    {
        return Err(bad("任务名称、发送端名称或密钥指纹无效"));
    }
    {
        let mut attempts = state.shared.attempts.lock().map_err(|_| busy())?;
        attempts.retain(|a| a.elapsed() < Duration::from_secs(60));
        if attempts.len() >= 30 {
            return Err(busy());
        }
        attempts.push_back(Instant::now());
    }
    let count: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM super_transfer_tasks WHERE expires_at>NOW()")
            .fetch_one(&state.pool)
            .await
            .map_err(db)?;
    if count >= 5000 {
        return Err(busy());
    }
    let id = Uuid::new_v4();
    let token = new_token();
    let t=sqlx::query_as::<_,Task>("INSERT INTO super_transfer_tasks(id,title,sender_label,owner_hash,key_commitment) VALUES($1,$2,$3,$4,$5) RETURNING *").bind(id).bind(input.title.trim()).bind(input.sender_label.trim()).bind(hex_hash(token.as_bytes())).bind(input.key_commitment).fetch_one(&state.pool).await.map_err(db)?;
    Ok(Json(json!({"task":t.public(&state),"owner_token":token})))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Batch {
    entries: Vec<Entry>,
}
async fn append(
    State(state): State<TransferState>,
    Path(id): Path<Uuid>,
    uri: Uri,
    headers: HeaderMap,
    Json(mut input): Json<Batch>,
) -> Result<Json<Value>> {
    origin(&headers, &uri)?;
    let t = task(&state, id).await?;
    owner(&t, &headers)?;
    if input.entries.is_empty() || input.entries.len() > 500 {
        return Err(bad("每批清单必须包含 1–500 个条目"));
    }
    for e in &mut input.entries {
        e.normalize()?;
    }
    let mut tx = state.pool.begin().await.map_err(db)?;
    let current: Task = sqlx::query_as("SELECT * FROM super_transfer_tasks WHERE id=$1 FOR UPDATE")
        .bind(id)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
    if current.status != "scanning" {
        return Err(fail(StatusCode::CONFLICT, "已发布的清单不可修改"));
    }
    // Retrying the exact previous batch is safe; different metadata is never overwritten.
    let start = input.entries[0].index as i64;
    if start < current.entry_count {
        let old=sqlx::query("SELECT idx,path,kind,size,sha256 FROM super_transfer_entries WHERE task_id=$1 AND idx>=$2 ORDER BY idx LIMIT $3").bind(id).bind(start).bind(input.entries.len() as i64).fetch_all(&mut *tx).await.map_err(db)?;
        let existing = old.iter().map(row_entry).collect::<Result<Vec<_>>>()?;
        if existing != input.entries {
            return Err(fail(
                StatusCode::CONFLICT,
                "重试批次与已保存清单不同，请重新创建任务",
            ));
        }
        return Ok(Json(json!({"entry_count":current.entry_count})));
    }
    if start != current.entry_count
        || current.entry_count + input.entries.len() as i64 > MAX_ENTRIES
    {
        return Err(bad("清单索引必须连续，或条目数已达上限"));
    }
    let mut files = 0i64;
    let mut directories = 0i64;
    let mut size = 0i64;
    let mut bytes = 0i64;
    for (i, e) in input.entries.iter().enumerate() {
        if e.index as i64 != start + i as i64 {
            return Err(bad("清单索引必须连续"));
        }
        files += i64::from(e.kind == "file");
        directories += i64::from(e.kind == "directory");
        size = size
            .checked_add(e.size)
            .ok_or(bad("总大小超出浏览器整数范围"))?;
        bytes += e.line().len() as i64;
    }
    if current.total_bytes + size > MAX_BYTES || current.manifest_bytes + bytes > MAX_MANIFEST {
        return Err(bad("总大小或清单元数据超出任务上限"));
    }
    // Serialize only this tool's metadata accounting, never core monitoring writes.
    sqlx::query("SELECT pg_advisory_xact_lock(73218644501)")
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    let used: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(manifest_bytes),0)::bigint FROM super_transfer_tasks",
    )
    .fetch_one(&mut *tx)
    .await
    .map_err(db)?;
    if used + bytes > GLOBAL_MANIFEST {
        return Err(fail(
            StatusCode::INSUFFICIENT_STORAGE,
            "传输元数据空间暂满，请等待过期任务清理后重试",
        ));
    }
    let data = serde_json::to_value(&input.entries).unwrap();
    sqlx::query("INSERT INTO super_transfer_entries(task_id,idx,path,folded_path,kind,size,sha256) SELECT $1,x.index,x.path,lower(x.path),x.kind,x.size,x.sha256 FROM jsonb_to_recordset($2) AS x(index integer,path text,kind text,size bigint,sha256 text)").bind(id).bind(data).execute(&mut *tx).await.map_err(|error|if error.as_database_error().is_some_and(|e|e.is_unique_violation()){bad("清单中存在重复或仅大小写不同的路径，无法安全保存")}else{db(error)})?;
    sqlx::query("UPDATE super_transfer_tasks SET file_count=file_count+$2,directory_count=directory_count+$3,total_bytes=total_bytes+$4,manifest_bytes=manifest_bytes+$5,entry_count=entry_count+$6 WHERE id=$1").bind(id).bind(files).bind(directories).bind(size).bind(bytes).bind(input.entries.len() as i64).execute(&mut *tx).await.map_err(db)?;
    tx.commit().await.map_err(db)?;
    Ok(Json(
        json!({"entry_count":current.entry_count+input.entries.len() as i64}),
    ))
}
fn row_entry(r: &sqlx::postgres::PgRow) -> Result<Entry> {
    Ok(Entry {
        index: r.try_get::<i32, _>("idx").map_err(db)? as u32,
        path: r.try_get("path").map_err(db)?,
        kind: r.try_get("kind").map_err(db)?,
        size: r.try_get("size").map_err(db)?,
        sha256: r.try_get("sha256").map_err(db)?,
    })
}
async fn entries(
    State(state): State<TransferState>,
    Path(id): Path<Uuid>,
    Query(page): Query<Page>,
) -> Result<Json<Value>> {
    let t = task(&state, id).await?;
    let rows=sqlx::query("SELECT idx,path,kind,size,sha256 FROM super_transfer_entries WHERE task_id=$1 AND idx>=$2 ORDER BY idx LIMIT 500").bind(id).bind(page.offset as i64).fetch_all(&state.pool).await.map_err(db)?;
    Ok(Json(
        json!({"entries":rows.iter().map(row_entry).collect::<Result<Vec<_>>>()?,"total":t.entry_count,"offset":page.offset,"manifest_sha256":t.manifest_sha256}),
    ))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Publish {
    entry_count: i64,
    manifest_sha256: String,
}
async fn publish(
    State(state): State<TransferState>,
    Path(id): Path<Uuid>,
    uri: Uri,
    headers: HeaderMap,
    Json(input): Json<Publish>,
) -> Result<Json<Value>> {
    origin(&headers, &uri)?;
    let t = task(&state, id).await?;
    owner(&t, &headers)?;
    if !valid_hash(&input.manifest_sha256) {
        return Err(bad("清单 SHA-256 无效"));
    }
    let mut tx = state.pool.begin().await.map_err(db)?;
    let t: Task = sqlx::query_as("SELECT * FROM super_transfer_tasks WHERE id=$1 FOR UPDATE")
        .bind(id)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
    if t.status != "scanning" || t.entry_count != input.entry_count || t.entry_count == 0 {
        return Err(fail(StatusCode::CONFLICT, "清单尚未完整扫描或已发布"));
    }
    let mut hash = Sha256::new();
    let mut files = HashSet::new();
    let mut parents = HashSet::new();
    let mut stream=sqlx::query("SELECT idx,path,kind,size,sha256 FROM super_transfer_entries WHERE task_id=$1 ORDER BY idx").bind(id).fetch(&mut *tx);
    while let Some(row) = stream.try_next().await.map_err(db)? {
        let entry = row_entry(&row)?;
        let folded = entry.path.to_lowercase();
        let parts = folded.split('/').collect::<Vec<_>>();
        for depth in 1..parts.len() {
            let parent = parts[..depth].join("/");
            if files.contains(&parent) {
                return Err(bad("清单中存在文件与目录层级冲突"));
            }
            parents.insert(parent);
        }
        if entry.kind == "file" {
            if parents.contains(&folded) {
                return Err(bad("清单中存在文件与目录层级冲突"));
            }
            files.insert(folded);
        }
        hash.update(entry.line().as_bytes());
    }
    drop(stream);
    if !same(&hex::encode(hash.finalize()), &input.manifest_sha256) {
        return Err(bad("平台复核清单 SHA-256 不一致，未发布"));
    }
    let published:Task=sqlx::query_as("UPDATE super_transfer_tasks SET status='ready',manifest_sha256=$2,published_at=NOW(),expires_at=NOW()+INTERVAL '7 days',scan_progress='{}' WHERE id=$1 RETURNING *").bind(id).bind(input.manifest_sha256).fetch_one(&mut *tx).await.map_err(db)?;
    tx.commit().await.map_err(db)?;
    Ok(Json(published.public(&state)))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ScanProgress {
    phase: String,
    files: u32,
    total_files: u32,
    bytes: i64,
    total_bytes: i64,
}
async fn progress(
    State(state): State<TransferState>,
    Path(id): Path<Uuid>,
    uri: Uri,
    headers: HeaderMap,
    Json(p): Json<ScanProgress>,
) -> Result<Json<Value>> {
    origin(&headers, &uri)?;
    let t = task(&state, id).await?;
    owner(&t, &headers)?;
    if p.phase.len() > 48
        || p.files > p.total_files
        || p.total_files as i64 > MAX_ENTRIES
        || p.bytes < 0
        || p.bytes > p.total_bytes
        || p.total_bytes > MAX_BYTES
    {
        return Err(bad("扫描进度无效"));
    }
    sqlx::query("UPDATE super_transfer_tasks SET scan_progress=$2 WHERE id=$1 AND status='scanning'").bind(id).bind(json!({"phase":p.phase,"files":p.files,"total_files":p.total_files,"bytes":p.bytes,"total_bytes":p.total_bytes})).execute(&state.pool).await.map_err(db)?;
    Ok(Json(json!({"ok":true})))
}
async fn close(
    State(state): State<TransferState>,
    Path(id): Path<Uuid>,
    uri: Uri,
    headers: HeaderMap,
) -> Result<Json<Value>> {
    origin(&headers, &uri)?;
    let t = task(&state, id).await?;
    owner(&t, &headers)?;
    sqlx::query("UPDATE super_transfer_tasks SET status='closed' WHERE id=$1")
        .bind(id)
        .execute(&state.pool)
        .await
        .map_err(db)?;
    if let Ok(mut rooms) = state.shared.rooms.lock() {
        if let Some(room) = rooms.remove(&id) {
            if let Some((_, tx)) = room.sender {
                let _ = tx.try_send(axum::extract::ws::Message::Close(None));
            }
            for peer in room.peers.into_values() {
                if let Some(tx) = peer.tx {
                    let _ = tx.try_send(axum::extract::ws::Message::Close(None));
                }
            }
        }
    }
    Ok(Json(json!({"ok":true})))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn metadata_is_portable_and_cannot_escape_destination() {
        for path in [
            "/etc/passwd",
            "../x",
            "a/../b",
            "C:/x",
            "a\\b",
            "a//b",
            "a\nname",
        ] {
            let mut e = Entry {
                index: 0,
                path: path.into(),
                kind: "file".into(),
                size: 0,
                sha256: Some(hex_hash(b"")),
            };
            assert!(e.normalize().is_err(), "{path}");
        }
        let mut e = Entry {
            index: 0,
            path: "数据/hello.bin".into(),
            kind: "file".into(),
            size: 0,
            sha256: Some(hex_hash(b"")),
        };
        assert!(e.normalize().is_ok());
        assert_eq!(
            e.line(),
            format!("[0,\"数据/hello.bin\",\"file\",0,\"{}\"]\n", hex_hash(b""))
        );
    }
}
