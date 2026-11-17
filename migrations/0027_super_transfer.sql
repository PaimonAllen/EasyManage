-- Browser-to-browser transfer: metadata only. Payload/cache never enters PostgreSQL.
SET LOCAL lock_timeout = '2s';
CREATE TABLE IF NOT EXISTS super_transfer_tasks (
 id UUID PRIMARY KEY, title TEXT NOT NULL CHECK(char_length(title) BETWEEN 1 AND 120),
 sender_label TEXT NOT NULL CHECK(char_length(sender_label) BETWEEN 1 AND 64),
 owner_hash TEXT NOT NULL CHECK(owner_hash ~ '^[a-f0-9]{64}$'),
 key_commitment TEXT NOT NULL CHECK(key_commitment ~ '^[a-f0-9]{64}$'),
 status TEXT NOT NULL DEFAULT 'scanning' CHECK(status IN ('scanning','ready','closed')),
 file_count BIGINT NOT NULL DEFAULT 0, directory_count BIGINT NOT NULL DEFAULT 0,
 total_bytes BIGINT NOT NULL DEFAULT 0 CHECK(total_bytes BETWEEN 0 AND 9007199254740991),
 entry_count BIGINT NOT NULL DEFAULT 0 CHECK(entry_count BETWEEN 0 AND 200000),
 manifest_sha256 TEXT, manifest_bytes BIGINT NOT NULL DEFAULT 0,
 scan_progress JSONB NOT NULL DEFAULT '{}',
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), published_at TIMESTAMPTZ,
 expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW()+INTERVAL '7 days'
);
CREATE INDEX IF NOT EXISTS super_transfer_expiry ON super_transfer_tasks(expires_at);
CREATE TABLE IF NOT EXISTS super_transfer_entries (
 task_id UUID NOT NULL REFERENCES super_transfer_tasks(id) ON DELETE CASCADE,
 idx INTEGER NOT NULL CHECK(idx BETWEEN 0 AND 199999), path TEXT NOT NULL CHECK(octet_length(path) BETWEEN 1 AND 4096),
 folded_path TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('file','directory')),
 size BIGINT NOT NULL CHECK(size BETWEEN 0 AND 9007199254740991), sha256 TEXT,
 PRIMARY KEY(task_id,idx), UNIQUE(task_id,folded_path),
 CHECK((kind='directory' AND size=0 AND sha256 IS NULL) OR (kind='file' AND sha256 IS NOT NULL AND sha256 ~ '^[a-f0-9]{64}$'))
);
