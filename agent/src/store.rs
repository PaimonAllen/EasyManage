use crate::report::PreparedReport;
use anyhow::{Context, Result};
#[cfg(target_os = "linux")]
use easymanage_protocol::HostSecurity;
use easymanage_protocol::{AgentPrivilege, AgentReport, HardwareDetails};
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions};
use sqlx::{Row, SqlitePool};
use std::path::Path;
use uuid::Uuid;

const OUTBOX_LIMIT: i64 = 1_000;
mod maintenance;

#[derive(PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(untagged)]
enum HardwareCacheOwner {
    // Keep the existing numeric owner of Linux cache entries.
    Uid(u32),
    Native {
        platform: String,
        principal: String,
        administrator: bool,
    },
}

impl From<&AgentPrivilege> for HardwareCacheOwner {
    fn from(privilege: &AgentPrivilege) -> Self {
        match &privilege.native {
            Some(native) => Self::Native {
                platform: native.platform.clone(),
                principal: native.principal.clone(),
                administrator: native.administrator,
            },
            None => Self::Uid(privilege.uid),
        }
    }
}

#[derive(Clone)]
pub struct Store {
    pool: SqlitePool,
    maintenance: std::sync::Arc<maintenance::Maintenance>,
}

impl Store {
    #[cfg(target_os = "linux")]
    pub(crate) async fn host_security(&self, uid: u32) -> Result<Option<HostSecurity>> {
        let Some(value) = self.metadata("host_security_v1").await? else {
            return Ok(None);
        };
        let Ok((cached_uid, snapshot)) = serde_json::from_str::<(u32, HostSecurity)>(&value) else {
            return Ok(None);
        };
        Ok((cached_uid == uid).then_some(snapshot))
    }
    #[cfg(target_os = "linux")]
    pub(crate) async fn save_host_security(&self, uid: u32, snapshot: &HostSecurity) -> Result<()> {
        self.set_metadata(
            "host_security_v1",
            &serde_json::to_string(&(uid, snapshot))?,
        )
        .await
    }
    #[cfg(target_os = "linux")]
    pub(crate) async fn network_capacity_cache(&self) -> Result<Option<String>> {
        self.metadata("network_capacity_v1").await
    }

    #[cfg(target_os = "linux")]
    pub(crate) async fn save_network_capacity_cache(&self, value: &str) -> Result<()> {
        self.set_metadata("network_capacity_v1", value).await
    }

    pub async fn proxy_enabled(&self) -> Result<bool> {
        match self.metadata("proxy_enabled").await?.as_deref() {
            None | Some("true") => Ok(true),
            Some("false") => Ok(false),
            _ => anyhow::bail!("stored proxy collection setting is invalid"),
        }
    }

    pub async fn save_proxy_enabled(&self, enabled: bool) -> Result<()> {
        self.set_metadata("proxy_enabled", if enabled { "true" } else { "false" })
            .await
    }

    pub async fn agent_control(&self) -> Result<easymanage_protocol::AgentControl> {
        match self.metadata("agent_control").await? {
            Some(value) => {
                serde_json::from_str(&value).context("stored monitoring control is invalid")
            }
            None => Ok(Default::default()),
        }
    }
    pub async fn save_agent_control(
        &self,
        control: &easymanage_protocol::AgentControl,
    ) -> Result<()> {
        self.set_metadata("agent_control", &serde_json::to_string(control)?)
            .await
    }
    pub async fn permissions_enabled(&self) -> Result<bool> {
        match self.metadata("permissions_enabled").await?.as_deref() {
            None | Some("true") => Ok(true),
            Some("false") => Ok(false),
            _ => anyhow::bail!("stored permission collection setting is invalid"),
        }
    }

    pub async fn save_permissions_enabled(&self, enabled: bool) -> Result<()> {
        self.set_metadata(
            "permissions_enabled",
            if enabled { "true" } else { "false" },
        )
        .await
    }

    pub async fn users_enabled(&self) -> Result<bool> {
        match self.metadata("users_enabled").await?.as_deref() {
            None | Some("true") => Ok(true),
            Some("false") => Ok(false),
            _ => anyhow::bail!("stored user collection setting is invalid"),
        }
    }

    pub async fn save_users_enabled(&self, enabled: bool) -> Result<()> {
        self.set_metadata("users_enabled", if enabled { "true" } else { "false" })
            .await
    }

    pub async fn hardware_details(
        &self,
        privilege: &AgentPrivilege,
    ) -> Result<Option<HardwareDetails>> {
        let Some(value) = self.metadata("hardware_details_v1").await? else {
            return Ok(None);
        };
        // A different account or elevation level requires a new observation.
        let Ok((owner, details)) =
            serde_json::from_str::<(HardwareCacheOwner, HardwareDetails)>(&value)
        else {
            return Ok(None);
        };
        Ok((owner == HardwareCacheOwner::from(privilege) && details.valid()).then_some(details))
    }

    pub async fn save_hardware_details(
        &self,
        privilege: &AgentPrivilege,
        details: &HardwareDetails,
    ) -> Result<()> {
        self.set_metadata(
            "hardware_details_v1",
            &serde_json::to_string(&(HardwareCacheOwner::from(privilege), details))?,
        )
        .await
    }

    pub async fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent() {
            let mut builder = std::fs::DirBuilder::new();
            builder.recursive(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            builder.create(parent).with_context(|| {
                format!("failed to create state directory {}", parent.display())
            })?;
        }
        let mut file_options = std::fs::OpenOptions::new();
        file_options.read(true).write(true).create(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            file_options.mode(0o600);
        }
        let state_file = file_options
            .open(path)
            .context("failed to open agent state file")?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            state_file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        }
        let fresh = state_file.metadata()?.len() == 0;
        let mut options = SqliteConnectOptions::new()
            .filename(path)
            .create_if_missing(true)
            .foreign_keys(true)
            .journal_mode(SqliteJournalMode::Wal)
            .pragma("journal_size_limit", "4194304");
        if fresh {
            options = options.pragma("auto_vacuum", "INCREMENTAL");
        }
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await
            .context("failed to open agent state database")?;

        sqlx::raw_sql(
            r"
            CREATE TABLE IF NOT EXISTS metadata (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS outbox (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                payload TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS outbox_software (
                digest TEXT PRIMARY KEY, payload TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS outbox_inventory (
                digest TEXT PRIMARY KEY, payload TEXT NOT NULL
            );
            ",
        )
        .execute(&pool)
        .await
        .context("failed to initialize agent state database")?;

        Ok(Self {
            pool,
            maintenance: std::sync::Arc::new(maintenance::Maintenance::new(path)),
        })
    }

    pub async fn node_id(&self) -> Result<Uuid> {
        let requested = std::env::var("EASYMANAGE_NODE_ID")
            .ok()
            .map(|value| Uuid::parse_str(&value).context("EASYMANAGE_NODE_ID is invalid"))
            .transpose()?;
        if let Some(value) = self.metadata("node_id").await? {
            let stored = Uuid::parse_str(&value).context("stored node_id is invalid")?;
            if requested.is_some_and(|requested| requested != stored) {
                anyhow::bail!("EASYMANAGE_NODE_ID differs from the persisted node identity");
            }
            return Ok(stored);
        }

        let id = requested.unwrap_or_else(Uuid::now_v7);
        self.set_metadata("node_id", &id.to_string()).await?;
        Ok(id)
    }

    pub async fn agent_token(&self) -> Result<Option<String>> {
        self.metadata("agent_token").await
    }

    pub async fn set_agent_token(&self, token: &str) -> Result<()> {
        self.set_metadata("agent_token", token).await
    }

    #[cfg(test)]
    async fn enqueue(&self, report: &AgentReport) -> Result<i64> {
        self.enqueue_prepared(&PreparedReport::new(report.clone())?)
            .await
    }

    pub async fn enqueue_prepared(&self, report: &PreparedReport) -> Result<i64> {
        let payload = report.queued()?;
        let mut transaction = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        // Check both keys in the same write transaction. On a cache hit SQLite
        // receives only the digests, even for very large software inventories.
        let (software_exists, inventory_exists): (bool, bool) = sqlx::query_as(
            "SELECT EXISTS(SELECT 1 FROM outbox_software WHERE digest=?1),
                    EXISTS(SELECT 1 FROM outbox_inventory WHERE digest=?2)",
        )
        .bind(&report.software_key)
        .bind(&report.inventory_key)
        .fetch_one(&mut *transaction)
        .await?;
        if !software_exists {
            sqlx::query("INSERT INTO outbox_software(digest,payload) VALUES(?1,?2)")
                .bind(&report.software_key)
                .bind(&report.software)
                .execute(&mut *transaction)
                .await?;
        }
        if !inventory_exists {
            sqlx::query("INSERT INTO outbox_inventory(digest,payload) VALUES(?1,?2)")
                .bind(&report.inventory_key)
                .bind(&report.inventory)
                .execute(&mut *transaction)
                .await?;
        }
        let id = sqlx::query("INSERT INTO outbox (payload, created_at) VALUES (?1, ?2)")
            .bind(payload)
            .bind(chrono::Utc::now().to_rfc3339())
            .execute(&mut *transaction)
            .await?
            .last_insert_rowid();
        sqlx::query(
            "DELETE FROM outbox WHERE id <= (SELECT id FROM outbox ORDER BY id DESC LIMIT 1 OFFSET ?1)",
        )
        .bind(OUTBOX_LIMIT)
        .execute(&mut *transaction)
        .await?;
        if !software_exists {
            sqlx::query("DELETE FROM outbox_software WHERE digest NOT IN (SELECT json_extract(payload,'$._software_key') FROM outbox WHERE json_type(payload,'$._software_key')='text')")
                .execute(&mut *transaction).await?;
        }
        if !inventory_exists {
            sqlx::query("DELETE FROM outbox_inventory WHERE digest NOT IN (SELECT json_extract(payload,'$._inventory_key') FROM outbox WHERE json_type(payload,'$._inventory_key')='text')")
                .execute(&mut *transaction).await?;
        }
        transaction.commit().await?;
        Ok(id)
    }

    pub async fn oldest(&self) -> Result<Option<(i64, AgentReport)>> {
        let row = sqlx::query("SELECT id, payload FROM outbox ORDER BY id LIMIT 1")
            .fetch_optional(&self.pool)
            .await?;
        if let Some(row) = row {
            let id = row.try_get::<i64, _>("id")?;
            let payload = row.try_get::<String, _>("payload")?;
            let mut value: serde_json::Value =
                serde_json::from_str(&payload).context("stored metrics report is invalid")?;
            if let Some(key) = value
                .get("_software_key")
                .and_then(serde_json::Value::as_str)
            {
                let software: String =
                    sqlx::query_scalar("SELECT payload FROM outbox_software WHERE digest=?1")
                        .bind(key)
                        .fetch_one(&self.pool)
                        .await
                        .context("stored software inventory is missing")?;
                value["metrics"]["software_packages"] = serde_json::from_str(&software)?;
            }
            if let Some(key) = value
                .get("_inventory_key")
                .and_then(serde_json::Value::as_str)
            {
                let inventory: String =
                    sqlx::query_scalar("SELECT payload FROM outbox_inventory WHERE digest=?1")
                        .bind(key)
                        .fetch_one(&self.pool)
                        .await
                        .context("stored inventory is missing")?;
                easymanage_protocol::report_inventory::restore(
                    &mut value["metrics"],
                    serde_json::from_str(&inventory)?,
                );
                value["protocol_version"] = value
                    .get("_original_protocol")
                    .cloned()
                    .context("stored inventory protocol is missing")?;
            }
            let report =
                serde_json::from_value(value).context("stored metrics report is invalid")?;
            Ok(Some((id, report)))
        } else {
            Ok(None)
        }
    }

    pub async fn acknowledge(&self, id: i64) -> Result<()> {
        sqlx::query("DELETE FROM outbox WHERE id = ?1")
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    async fn metadata(&self, key: &str) -> Result<Option<String>> {
        sqlx::query_scalar("SELECT value FROM metadata WHERE key = ?1")
            .bind(key)
            .fetch_optional(&self.pool)
            .await
            .map_err(Into::into)
    }

    async fn set_metadata(&self, key: &str, value: &str) -> Result<()> {
        sqlx::query(
            "INSERT INTO metadata (key, value) VALUES (?1, ?2) \
             ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE metadata.value IS NOT excluded.value",
        )
        .bind(key)
        .bind(value)
        .execute(&self.pool)
        .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::{OUTBOX_LIMIT, Store};
    use easymanage_protocol::AgentReport;
    use serde_json::json;
    use std::path::PathBuf;
    use uuid::Uuid;

    struct TemporaryState {
        directory: PathBuf,
    }

    impl TemporaryState {
        fn new() -> Self {
            // VM/bwrap test runner provides the temporary filesystem. Never reuse a real agent path.
            let directory =
                std::env::temp_dir().join(format!("easymanage-state-test-{}", Uuid::new_v4()));
            let mut builder = std::fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            builder.create(&directory).expect("private test directory");
            Self { directory }
        }

        fn database(&self) -> PathBuf {
            self.directory.join("path with spaces/state.db")
        }
    }

    impl Drop for TemporaryState {
        fn drop(&mut self) {
            // This unique directory is owned exclusively by this test and contains no host state.
            let _ = std::fs::remove_dir_all(&self.directory);
        }
    }

    fn report(node_id: Uuid, uptime: u64) -> AgentReport {
        serde_json::from_value(json!({
            "protocol_version": easymanage_protocol::PROTOCOL_VERSION,
            "node_id": node_id,
            "agent_version": "test",
            "inventory": {
                "hostname": "isolated-test-node", "os_name": "Linux", "os_version": "test",
                "kernel_version": "test", "architecture": "test", "cpu_model": "test",
                "cpu_logical_cores": 1, "cpu_physical_cores": 1
            },
            "metrics": {
                "collected_at": "2026-09-21T00:00:00Z", "cpu_usage_percent": 0.0,
                "load_average_one": 0.0, "load_average_five": 0.0, "load_average_fifteen": 0.0,
                "memory_total_bytes": 1024, "memory_used_bytes": 128,
                "swap_total_bytes": 0, "swap_used_bytes": 0, "uptime_seconds": uptime,
                "disks": [], "networks": [], "gpus": []
            }
        }))
        .expect("valid test report")
    }

    #[test]
    fn prepared_heartbeats_preserve_full_and_partially_cached_wire_formats() {
        use easymanage_protocol::{
            INVENTORY_CACHE_PROTOCOL_VERSION, SOFTWARE_CACHE_PROTOCOL_VERSION, report_inventory,
        };
        let mut original = report(Uuid::new_v4(), 123);
        original
            .metrics
            .software_packages
            .push(easymanage_protocol::SoftwarePackage {
                name: "测试-package".into(),
                version: "v1".into(),
            });
        original
            .metrics
            .running_services
            .push(easymanage_protocol::ServiceStatus {
                name: "fixture".into(),
                state: "running".into(),
            });
        let original_json = serde_json::to_value(&original).unwrap();
        let prepared = crate::report::PreparedReport::new(original).unwrap();
        for reuse_software in [false, true] {
            for reuse_inventory in [false, true] {
                let mut expected = original_json.clone();
                if reuse_software {
                    expected["metrics"]["software_packages"] = json!([]);
                    expected["reuse_software_inventory"] = true.into();
                    expected["protocol_version"] = SOFTWARE_CACHE_PROTOCOL_VERSION.into();
                }
                if reuse_inventory {
                    let inventory = report_inventory::take(&mut expected["metrics"]);
                    expected["reuse_inventory"] =
                        report_inventory::digest(&inventory).unwrap().into();
                    expected["protocol_version"] = INVENTORY_CACHE_PROTOCOL_VERSION.into();
                }
                let body = prepared.wire(reuse_software, reuse_inventory).unwrap();
                assert_eq!(
                    serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
                    expected
                );
            }
        }
    }

    #[tokio::test]
    async fn user_collection_switch_survives_reopen() {
        let state = TemporaryState::new();
        let store = Store::open(&state.database()).await.unwrap();
        assert!(store.users_enabled().await.unwrap());
        assert!(store.permissions_enabled().await.unwrap());
        assert!(store.proxy_enabled().await.unwrap());
        assert_eq!(
            store.agent_control().await.unwrap(),
            easymanage_protocol::AgentControl::default()
        );
        let paused = easymanage_protocol::AgentControl {
            revision: 7,
            paused: true,
        };
        store.save_agent_control(&paused).await.unwrap();
        store.save_users_enabled(false).await.unwrap();
        store.save_permissions_enabled(false).await.unwrap();
        store.save_proxy_enabled(false).await.unwrap();
        store.pool.close().await;
        let reopened = Store::open(&state.database()).await.unwrap();
        assert!(!reopened.users_enabled().await.unwrap());
        assert!(!reopened.permissions_enabled().await.unwrap());
        assert!(!reopened.proxy_enabled().await.unwrap());
        assert_eq!(reopened.agent_control().await.unwrap(), paused);
        reopened.save_users_enabled(true).await.unwrap();
        assert!(reopened.users_enabled().await.unwrap());
        assert!(
            !reopened.permissions_enabled().await.unwrap(),
            "user switch does not change permission collection"
        );
        reopened.save_permissions_enabled(true).await.unwrap();
        reopened.save_proxy_enabled(true).await.unwrap();
        assert!(reopened.proxy_enabled().await.unwrap());
        assert!(reopened.permissions_enabled().await.unwrap());
    }

    #[tokio::test]
    async fn durable_reports_share_software_without_losing_versions_or_legacy_outboxes() {
        let state = TemporaryState::new();
        let store = Store::open(&state.database()).await.unwrap();
        let mut report = report(Uuid::new_v4(), 1);
        report.metrics.software_packages = (0..100)
            .map(|index| easymanage_protocol::SoftwarePackage {
                name: format!("shared-software-marker-{index}"),
                version: "1".into(),
            })
            .collect();
        let first = store.enqueue(&report).await.unwrap();
        let second = store.enqueue(&report).await.unwrap();
        let cached: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM outbox_software")
            .fetch_one(&store.pool)
            .await
            .unwrap();
        assert_eq!(cached, 1);
        let payload: String = sqlx::query_scalar("SELECT payload FROM outbox WHERE id=?1")
            .bind(first)
            .fetch_one(&store.pool)
            .await
            .unwrap();
        assert!(!payload.contains("shared-software-marker"));
        assert!(
            serde_json::from_str::<serde_json::Value>(&payload).unwrap()["_inventory_key"]
                .is_string()
        );
        report.metrics.software_packages[0].version = "2".into();
        store.enqueue(&report).await.unwrap();
        assert_eq!(
            store
                .oldest()
                .await
                .unwrap()
                .unwrap()
                .1
                .metrics
                .software_packages[0]
                .version,
            "1"
        );
        store.acknowledge(first).await.unwrap();
        store.acknowledge(second).await.unwrap();
        store.pool.close().await;
        let reopened = Store::open(&state.database()).await.unwrap();
        assert_eq!(
            reopened
                .oldest()
                .await
                .unwrap()
                .unwrap()
                .1
                .metrics
                .software_packages[0]
                .version,
            "2"
        );
        report.metrics.software_packages[0].version = "3".into();
        reopened.enqueue(&report).await.unwrap();
        let cached: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM outbox_software")
            .fetch_one(&reopened.pool)
            .await
            .unwrap();
        assert_eq!(
            cached, 2,
            "unused old inventory is collected while active queued versions survive"
        );
        sqlx::query("DELETE FROM outbox")
            .execute(&reopened.pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO outbox(payload,created_at) VALUES(?1,'legacy')")
            .bind(serde_json::to_string(&report).unwrap())
            .execute(&reopened.pool)
            .await
            .unwrap();
        assert_eq!(
            reopened
                .oldest()
                .await
                .unwrap()
                .unwrap()
                .1
                .metrics
                .software_packages[0]
                .version,
            "3",
            "pre-upgrade report format remains readable"
        );
    }

    #[tokio::test]
    async fn queued_inventory_keeps_each_version_across_restart_without_repeating_large_values() {
        let state = TemporaryState::new();
        let store = Store::open(&state.database()).await.unwrap();
        let mut report = report(Uuid::new_v4(), 1);
        report.metrics.inventory_collected_at = Some(chrono::Utc::now());
        report.metrics.hardware_details = Some(
            serde_json::from_value(serde_json::json!({
                "collected_at":"2026-11-05T00:00:00Z", "processors":[], "motherboard":[],
                "memory":[], "graphics":[], "displays":[], "disks":[], "audio":[], "network":[],
                "notes":[]
            }))
            .unwrap(),
        );
        let expected = serde_json::to_value(&report).unwrap();
        let first = store.enqueue(&report).await.unwrap();
        let second = store.enqueue(&report).await.unwrap();
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM outbox_inventory")
            .fetch_one(&store.pool)
            .await
            .unwrap();
        assert_eq!(count, 1);
        report.metrics.inventory_collected_at =
            Some(chrono::Utc::now() + chrono::Duration::seconds(60));
        let changed = serde_json::to_value(&report).unwrap();
        store.enqueue(&report).await.unwrap();
        store.pool.close().await;
        let store = Store::open(&state.database()).await.unwrap();
        assert_eq!(
            serde_json::to_value(store.oldest().await.unwrap().unwrap().1).unwrap(),
            expected
        );
        store.acknowledge(first).await.unwrap();
        store.acknowledge(second).await.unwrap();
        assert_eq!(
            serde_json::to_value(store.oldest().await.unwrap().unwrap().1).unwrap(),
            changed
        );
    }

    #[tokio::test]
    async fn unchanged_metadata_does_not_generate_repeated_sqlite_writes() {
        let state = TemporaryState::new();
        let store = Store::open(&state.database()).await.unwrap();
        store
            .set_metadata("unchanged-setting", "retained")
            .await
            .unwrap();
        let before: i64 = sqlx::query_scalar("SELECT total_changes()")
            .fetch_one(&store.pool)
            .await
            .unwrap();
        for _ in 0..8 {
            store
                .set_metadata("unchanged-setting", "retained")
                .await
                .unwrap();
        }
        let after: i64 = sqlx::query_scalar("SELECT total_changes()")
            .fetch_one(&store.pool)
            .await
            .unwrap();
        assert_eq!(before, after);
        let journal: i64 = sqlx::query_scalar("PRAGMA journal_size_limit")
            .fetch_one(&store.pool)
            .await
            .unwrap();
        assert_eq!(journal, 4 * 1024 * 1024);
        let mode: i64 = sqlx::query_scalar("PRAGMA auto_vacuum")
            .fetch_one(&store.pool)
            .await
            .unwrap();
        assert_eq!(mode, 2);
    }

    #[tokio::test]
    async fn idle_legacy_compaction_keeps_identity_settings_and_unacknowledged_reports() {
        let state = TemporaryState::new();
        let store = Store::open(&state.database()).await.unwrap();
        store
            .set_metadata("node_id", &Uuid::new_v4().to_string())
            .await
            .unwrap();
        store
            .set_metadata("agent_token", "retained-test-identity")
            .await
            .unwrap();
        store.save_users_enabled(false).await.unwrap();
        let identity = store.metadata("node_id").await.unwrap();
        // Reproduce a legacy non-auto-vacuum database with already freed pages.
        sqlx::query("PRAGMA auto_vacuum=NONE")
            .execute(&store.pool)
            .await
            .unwrap();
        sqlx::query("VACUUM").execute(&store.pool).await.unwrap();
        sqlx::raw_sql("CREATE TABLE temporary_bloat(payload BLOB); INSERT INTO temporary_bloat VALUES(zeroblob(25165824)); DELETE FROM temporary_bloat;")
            .execute(&store.pool).await.unwrap();
        sqlx::query("PRAGMA wal_checkpoint(TRUNCATE)")
            .fetch_all(&store.pool)
            .await
            .unwrap();
        let current = crate::report::PreparedReport::new(report(Uuid::new_v4(), 7)).unwrap();
        let id = store.enqueue_prepared(&current).await.unwrap();
        assert!(
            !store.maintain_once(&current).await.unwrap(),
            "a pending report prevents idle compaction"
        );
        assert_eq!(store.oldest().await.unwrap().unwrap().0, id);
        store.acknowledge(id).await.unwrap();
        let before = std::fs::metadata(state.database()).unwrap().len();
        assert!(before > 16 * 1024 * 1024);
        sqlx::raw_sql("INSERT INTO outbox_software VALUES('unused', '[]'); INSERT INTO outbox_inventory VALUES('unused', '{}');")
            .execute(&store.pool).await.unwrap();
        assert!(store.maintain_once(&current).await.unwrap());
        let software: Vec<String> = sqlx::query_scalar("SELECT digest FROM outbox_software")
            .fetch_all(&store.pool)
            .await
            .unwrap();
        let inventory: Vec<String> = sqlx::query_scalar("SELECT digest FROM outbox_inventory")
            .fetch_all(&store.pool)
            .await
            .unwrap();
        assert_eq!(software, [current.software_key]);
        assert_eq!(inventory, [current.inventory_key]);
        let after = std::fs::metadata(state.database()).unwrap().len();
        assert!(
            after < 1024 * 1024,
            "legacy free pages must be physically reclaimed"
        );
        assert_eq!(store.metadata("node_id").await.unwrap(), identity);
        assert_eq!(
            store.agent_token().await.unwrap().as_deref(),
            Some("retained-test-identity")
        );
        assert!(!store.users_enabled().await.unwrap());
        assert!(store.oldest().await.unwrap().is_none());
        let mode: i64 = sqlx::query_scalar("PRAGMA auto_vacuum")
            .fetch_one(&store.pool)
            .await
            .unwrap();
        assert_eq!(mode, 2);
        store.pool.close().await;
        let reopened = Store::open(&state.database()).await.unwrap();
        assert_eq!(reopened.metadata("node_id").await.unwrap(), identity);
        assert!(!reopened.users_enabled().await.unwrap());
    }

    #[tokio::test]
    async fn hardware_cache_survives_reopen_and_is_scoped_to_privilege() {
        use easymanage_protocol::{AgentPrivilege, HardwareDetails, NativeIdentity};

        let temporary = TemporaryState::new();
        let store = Store::open(&temporary.database()).await.unwrap();
        let details: HardwareDetails = serde_json::from_value(json!({
            "collected_at": "2026-10-07T00:00:00Z", "processors": ["fixture"],
            "motherboard": [], "memory": [], "graphics": [], "displays": [],
            "disks": ["first disk"], "audio": [], "network": [], "notes": []
        }))
        .unwrap();
        let linux = AgentPrivilege {
            uid: 1001,
            ..Default::default()
        };
        store
            .set_metadata(
                "hardware_details_v1",
                &serde_json::to_string(&(linux.uid, &details)).unwrap(),
            )
            .await
            .unwrap();
        assert!(
            store
                .hardware_details(&AgentPrivilege::default())
                .await
                .unwrap()
                .is_none()
        );
        let cached = store.hardware_details(&linux).await.unwrap().unwrap();
        assert_eq!(cached.collected_at, details.collected_at);
        assert_eq!(cached.disks, details.disks);

        let windows = AgentPrivilege {
            uid: u32::MAX,
            native: Some(NativeIdentity {
                platform: "windows".into(),
                principal: "S-1-5-21-1-2-3-1001".into(),
                administrator: false,
                capabilities: vec![],
            }),
            ..Default::default()
        };
        store
            .save_hardware_details(&windows, &details)
            .await
            .unwrap();
        store.pool.close().await;
        let store = Store::open(&temporary.database()).await.unwrap();
        let cached = store.hardware_details(&windows).await.unwrap().unwrap();
        assert_eq!(cached.collected_at, details.collected_at);
        assert_eq!(cached.disks, details.disks);

        let mut different_privilege = windows.clone();
        different_privilege.native.as_mut().unwrap().administrator = true;
        assert!(
            store
                .hardware_details(&different_privilege)
                .await
                .unwrap()
                .is_none()
        );
        different_privilege.native.as_mut().unwrap().administrator = false;
        different_privilege.native.as_mut().unwrap().principal = "S-1-5-21-1-2-3-1002".into();
        assert!(
            store
                .hardware_details(&different_privilege)
                .await
                .unwrap()
                .is_none()
        );

        let mut refreshed = details;
        refreshed.collected_at += chrono::Duration::hours(24);
        refreshed.disks = vec!["replacement disk".into()];
        store
            .save_hardware_details(&windows, &refreshed)
            .await
            .unwrap();
        let cached = store.hardware_details(&windows).await.unwrap().unwrap();
        assert_eq!(cached.collected_at, refreshed.collected_at);
        assert_eq!(cached.disks, refreshed.disks);
    }

    #[tokio::test]
    async fn node_identity_and_credentials_survive_reopen() {
        let state = TemporaryState::new();
        let store = Store::open(&state.database())
            .await
            .expect("open new state");
        // No process-environment mutations: these tests can safely execute concurrently.
        let original = store.node_id().await.expect("initial node identity");
        store
            .set_agent_token("test-persisted-agent-credential")
            .await
            .expect("persist token");
        assert_eq!(store.node_id().await.expect("stable identity"), original);
        store.pool.close().await;

        let reopened = Store::open(&state.database())
            .await
            .expect("reopen existing state");
        assert_eq!(reopened.node_id().await.expect("same identity"), original);
        assert_eq!(
            reopened
                .agent_token()
                .await
                .expect("persisted credential")
                .as_deref(),
            Some("test-persisted-agent-credential")
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(state.database())
                    .expect("state permissions")
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }
        reopened.pool.close().await;
    }

    #[tokio::test]
    async fn unacknowledged_reports_survive_failure_and_process_restart() {
        let state = TemporaryState::new();
        let store = Store::open(&state.database()).await.expect("open queue");
        let node_id = store.node_id().await.expect("node identity");
        store
            .enqueue(&report(node_id, 10))
            .await
            .expect("first sample");
        store
            .enqueue(&report(node_id, 20))
            .await
            .expect("second sample");
        let (first_id, first) = store
            .oldest()
            .await
            .expect("read first")
            .expect("queued sample");
        assert_eq!(first.metrics.uptime_seconds, 10);
        // A timeout/rejected report never calls acknowledge; repeat reads must preserve it.
        assert_eq!(
            store
                .oldest()
                .await
                .expect("retry")
                .expect("still queued")
                .0,
            first_id
        );
        store.pool.close().await;

        let reopened = Store::open(&state.database()).await.expect("reopen queue");
        let (retry_id, retry) = reopened
            .oldest()
            .await
            .expect("retry after restart")
            .expect("durable sample");
        assert_eq!(retry_id, first_id);
        assert_eq!(retry.node_id, node_id);
        reopened
            .acknowledge(retry_id)
            .await
            .expect("acknowledge accepted sample");
        let (second_id, second) = reopened
            .oldest()
            .await
            .expect("next sample")
            .expect("second remains");
        assert_eq!(second.metrics.uptime_seconds, 20);
        assert!(second_id > retry_id);
        // Repeated ACKs are harmless and cannot delete another sample.
        reopened.acknowledge(retry_id).await.expect("duplicate ACK");
        assert_eq!(
            reopened
                .oldest()
                .await
                .expect("read after duplicate ACK")
                .expect("second remains")
                .0,
            second_id
        );
        reopened.acknowledge(second_id).await.expect("final ACK");
        assert!(reopened.oldest().await.expect("empty queue").is_none());
        reopened.pool.close().await;
    }

    #[tokio::test]
    async fn latest_acknowledgement_preserves_unaccepted_history() {
        let state = TemporaryState::new();
        let store = Store::open(&state.database()).await.expect("open queue");
        let node_id = store.node_id().await.expect("node identity");
        let first_id = store
            .enqueue(&report(node_id, 10))
            .await
            .expect("historical sample");
        let second_id = store
            .enqueue(&report(node_id, 20))
            .await
            .expect("historical sample");
        let latest_id = store
            .enqueue(&report(node_id, 30))
            .await
            .expect("fresh heartbeat");
        assert!(first_id < second_id && second_id < latest_id);
        // The current heartbeat is sent first even when history is pending; its ACK is precise.
        store.acknowledge(latest_id).await.expect("latest accepted");
        let (queued_id, queued) = store
            .oldest()
            .await
            .expect("oldest pending")
            .expect("history remains");
        assert_eq!(queued_id, first_id);
        assert_eq!(queued.metrics.uptime_seconds, 10);
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM outbox")
            .fetch_one(&store.pool)
            .await
            .expect("pending history count");
        assert_eq!(count, 2);
        let acknowledged_count: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM outbox WHERE id = ?1")
                .bind(latest_id)
                .fetch_one(&store.pool)
                .await
                .expect("latest removed");
        assert_eq!(acknowledged_count, 0);
        store.pool.close().await;
    }

    #[tokio::test]
    async fn long_offline_queue_keeps_newest_samples_with_bounded_growth() {
        let state = TemporaryState::new();
        let store = Store::open(&state.database()).await.expect("open queue");
        let node_id = store.node_id().await.expect("node identity");
        let payload = serde_json::to_string(&report(node_id, 1)).expect("fixture payload");
        // Seed an offline backlog in one transaction instead of a thousand slow per-sample writes.
        sqlx::query(
            "WITH RECURSIVE sequence(number) AS (SELECT 1 UNION ALL SELECT number + 1 FROM sequence WHERE number < ?1) \
             INSERT INTO outbox(payload, created_at) SELECT ?2, '2026-09-21T00:00:00Z' FROM sequence",
        )
        .bind(OUTBOX_LIMIT)
        .bind(payload)
        .execute(&store.pool)
        .await
        .expect("offline backlog");
        let first_id = store
            .oldest()
            .await
            .expect("first queued")
            .expect("backlog")
            .0;
        store
            .enqueue(&report(node_id, 999))
            .await
            .expect("fresh sample");
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM outbox")
            .fetch_one(&store.pool)
            .await
            .expect("bounded queue count");
        assert_eq!(count, OUTBOX_LIMIT);
        assert!(
            store
                .oldest()
                .await
                .expect("remaining backlog")
                .expect("backlog retained")
                .0
                > first_id
        );
        let latest: String =
            sqlx::query_scalar("SELECT payload FROM outbox ORDER BY id DESC LIMIT 1")
                .fetch_one(&store.pool)
                .await
                .expect("latest sample retained");
        assert_eq!(
            serde_json::from_str::<AgentReport>(&latest)
                .expect("latest report")
                .metrics
                .uptime_seconds,
            999
        );
        store.pool.close().await;
    }
    #[tokio::test]
    #[ignore = "synthetic heartbeat performance fixture; run explicitly in isolation"]
    async fn benchmark_cached_heartbeats() {
        let report_count = 100;
        let state = TemporaryState::new();
        let store = Store::open(&state.database()).await.unwrap();
        let node = Uuid::from_u128(1);
        let mut template = report(node, 1);
        template.metrics.inventory_collected_at = Some("2026-11-01T00:00:00Z".parse().unwrap());
        template.metrics.software_packages = (0..2000)
            .map(|n| easymanage_protocol::SoftwarePackage {
                name: format!("fixture-software-package-{n}"),
                version: format!("1.4.{n}"),
            })
            .collect();
        template.metrics.running_services = (0..200)
            .map(|n| easymanage_protocol::ServiceStatus {
                name: format!("fixture-service-{n}"),
                state: "running".into(),
            })
            .collect();
        sqlx::query("PRAGMA wal_autocheckpoint=0")
            .execute(&store.pool)
            .await
            .unwrap();
        let mut wire_bytes = 0;
        let mut started = std::time::Instant::now();
        for index in 0..=report_count {
            let mut report = template.clone();
            report.metrics.uptime_seconds += index;
            let report = crate::report::PreparedReport::new(report).unwrap();
            let id = store.enqueue_prepared(&report).await.unwrap();
            let bytes = std::hint::black_box(report.wire(true, true).unwrap());
            store.acknowledge(id).await.unwrap();
            if index == 0 {
                sqlx::query("PRAGMA wal_checkpoint(TRUNCATE)")
                    .execute(&store.pool)
                    .await
                    .unwrap();
                started = std::time::Instant::now();
            } else {
                wire_bytes += bytes.len();
            }
        }
        let elapsed = started.elapsed();
        let (_, frames, _): (i64, i64, i64) = sqlx::query_as("PRAGMA wal_checkpoint(PASSIVE)")
            .fetch_one(&store.pool)
            .await
            .unwrap();
        println!(
            "HEARTBEATS={report_count} ELAPSED_US={} WIRE_BYTES={wire_bytes} WAL_FRAMES={frames}",
            elapsed.as_micros()
        );
    }
}
