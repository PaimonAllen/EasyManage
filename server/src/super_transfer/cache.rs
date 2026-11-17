use super::*;
use axum::body::Bytes;
#[derive(Default)]
pub(super) struct Cache {
    ready: HashMap<(Uuid, u32, u32), Cached>,
    pending: HashMap<(Uuid, [u8; 8]), Assembly>,
    used: usize,
}
struct Cached {
    data: Bytes,
    expires: DateTime<Utc>,
    at: Instant,
}
struct Assembly {
    file: u32,
    block: u32,
    total: usize,
    data: Vec<u8>,
    expires: DateTime<Utc>,
    at: Instant,
}
impl Cache {
    pub fn bytes(&self, id: Uuid) -> usize {
        self.ready
            .iter()
            .filter(|(k, _)| k.0 == id)
            .map(|(_, v)| v.data.len())
            .sum::<usize>()
            + self
                .pending
                .iter()
                .filter(|(k, _)| k.0 == id)
                .map(|(_, v)| v.total)
                .sum::<usize>()
    }
    pub fn reap(&mut self, now: DateTime<Utc>) {
        self.ready.retain(|_, v| v.expires > now);
        self.pending
            .retain(|_, v| v.expires > now && v.at.elapsed() < Duration::from_secs(60));
        self.recount();
        // Release cached payload before it competes with the controller's core work.
        if available_kib().is_some_and(|available| available < 2 * 1024 * 1024) {
            self.ready.clear();
            self.pending.clear();
            self.used = 0;
        }
    }
    fn recount(&mut self) {
        self.used = self.ready.values().map(|v| v.data.len()).sum::<usize>()
            + self.pending.values().map(|v| v.total).sum::<usize>();
    }
    fn evict(&mut self, task: Option<Uuid>) -> bool {
        let key = self
            .ready
            .iter()
            .filter(|(k, _)| task.is_none_or(|t| k.0 == t))
            .min_by_key(|(_, v)| v.at)
            .map(|(k, _)| *k);
        if let Some(key) = key {
            self.ready.remove(&key);
            self.recount();
            true
        } else {
            false
        }
    }
    pub fn push(&mut self, id: Uuid, expires: DateTime<Utc>, entry_count: i64, packet: &[u8]) {
        // This cache understands framing only. It never holds a decryption key.
        if packet.len() < 24 {
            return;
        }
        let u32at = |at| u32::from_be_bytes(packet[at..at + 4].try_into().unwrap());
        let file = u32at(0);
        let block = u32at(4);
        let message: [u8; 8] = packet[8..16].try_into().unwrap();
        let offset = u32at(16) as usize;
        let total = u32at(20) as usize;
        let bytes = &packet[24..];
        if file as i64 >= entry_count
            || !(77..=BLOCK + 128).contains(&total)
            || offset + bytes.len() > total
        {
            return;
        }
        let key = (id, message);
        if offset == 0 && !self.pending.contains_key(&key) {
            self.reap(Utc::now());
            if self.pending.keys().filter(|k| k.0 == id).count() >= 4 {
                return;
            }
            // Leave core services headroom. Exhausting cache never stops live relay.
            if !available_kib().is_some_and(|available| available >= 2 * 1024 * 1024) {
                return;
            }
            while self.bytes(id) + total > TASK_CACHE
                || self.ready.keys().filter(|k| k.0 == id).count() >= 4096
            {
                if !self.evict(Some(id)) {
                    return;
                }
            }
            while self.used + total > GLOBAL_CACHE || self.ready.len() >= 16384 {
                if !self.evict(None) {
                    return;
                }
            }
            self.pending.insert(
                key,
                Assembly {
                    file,
                    block,
                    total,
                    data: Vec::with_capacity(total),
                    expires,
                    at: Instant::now(),
                },
            );
            self.used += total;
        }
        let Some(a) = self.pending.get_mut(&key) else {
            return;
        };
        if a.file != file || a.block != block || a.total != total || a.data.len() != offset {
            self.pending.remove(&key);
            self.recount();
            return;
        }
        a.data.extend_from_slice(bytes);
        if a.data.len() == a.total {
            let a = self.pending.remove(&key).unwrap();
            if a.data.starts_with(b"STF1") {
                self.ready.insert(
                    (id, file, block),
                    Cached {
                        data: Bytes::from(a.data),
                        expires: a.expires,
                        at: Instant::now(),
                    },
                );
            }
            self.recount();
        }
    }
    fn take(&mut self, id: Uuid, file: u32, block: u32) -> Option<Bytes> {
        self.reap(Utc::now());
        self.ready.get_mut(&(id, file, block)).map(|v| {
            v.at = Instant::now();
            v.data.clone()
        })
    }
}
fn available_kib() -> Option<usize> {
    std::fs::read_to_string("/proc/meminfo")
        .ok()?
        .lines()
        .find_map(|line| {
            line.strip_prefix("MemAvailable:")?
                .split_whitespace()
                .next()?
                .parse()
                .ok()
        })
}
pub(super) async fn get(
    State(state): State<TransferState>,
    Path((id, file, block)): Path<(Uuid, u32, u32)>,
) -> Result<Response> {
    let t = task(&state, id).await?;
    if t.status != "ready" {
        return Err(fail(StatusCode::CONFLICT, "任务未开放接收"));
    }
    let data = state
        .shared
        .cache
        .lock()
        .map_err(|_| busy())?
        .take(id, file, block)
        .ok_or(fail(
            StatusCode::NOT_FOUND,
            "此分块不在内存缓存中，需要发送端在线",
        ))?;
    Ok((
        [
            ("content-type", "application/octet-stream"),
            ("cache-control", "no-store"),
            ("x-transfer-cache", "encrypted-memory"),
        ],
        data,
    )
        .into_response())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cache_only_accepts_ordered_bounded_ciphertext_and_reaps() {
        let mut c = Cache::default();
        let id = Uuid::new_v4();
        let future = Utc::now() + chrono::Duration::days(7);
        let mut p = vec![0u8; 24 + 85];
        p[23] = 85;
        p[24..28].copy_from_slice(b"STF1");
        c.push(id, future, 1, &p);
        assert_eq!(c.bytes(id), 85);
        assert!(c.take(id, 0, 0).is_some());
        c.reap(future + chrono::Duration::seconds(1));
        assert_eq!(c.used, 0);
        let mut invalid = p;
        invalid[20..24].copy_from_slice(&u32::MAX.to_be_bytes());
        c.push(id, future, 1, &invalid);
        assert_eq!(c.used, 0);
    }
    #[test]
    fn task_cache_evicts_before_exceeding_real_512_mib_budget() {
        let mut cache = Cache::default();
        let id = Uuid::new_v4();
        let expires = Utc::now() + chrono::Duration::days(7);
        let total = BLOCK + 76;
        let mut packet = vec![0u8; 24 + total];
        packet[20..24].copy_from_slice(&(total as u32).to_be_bytes());
        packet[24..28].copy_from_slice(b"STF1");
        for block in 0..66u32 {
            packet[4..8].copy_from_slice(&block.to_be_bytes());
            packet[8..16].copy_from_slice(&(block as u64).to_be_bytes());
            cache.push(id, expires, 1, &packet);
            assert!(cache.bytes(id) <= TASK_CACHE);
        }
        assert!(
            cache.take(id, 0, 0).is_none(),
            "oldest ciphertext must be evicted"
        );
        assert!(
            cache.take(id, 0, 65).is_some(),
            "latest ciphertext must remain usable"
        );
        assert!(cache.bytes(id) > TASK_CACHE - 2 * BLOCK);
    }
}
