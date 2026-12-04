CREATE TABLE data_backup_jobs (
    id UUID PRIMARY KEY,
    owner_hash TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('quick', 'compare', 'incremental', 'mirror')),
    status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'interrupted', 'failed', 'discarded')),
    left_node UUID NOT NULL,
    right_node UUID NOT NULL,
    left_path TEXT NOT NULL,
    right_path TEXT NOT NULL,
    progress JSONB NOT NULL DEFAULT '{}',
    summary JSONB,
    snapshots JSONB NOT NULL DEFAULT '[]',
    report_available BOOLEAN NOT NULL DEFAULT FALSE,
    message TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at TIMESTAMPTZ
);

CREATE INDEX data_backup_jobs_owner ON data_backup_jobs (owner_hash, created_at DESC);
CREATE INDEX data_backup_reports_pair ON data_backup_jobs
    (left_node, right_node, mode, finished_at DESC) WHERE report_available;
CREATE INDEX data_backup_jobs_running ON data_backup_jobs (status) WHERE status = 'running';

-- Only differences are retained. Each browsable page is one TOAST-compressible value.
CREATE TABLE data_backup_report_pages (
    job_id UUID NOT NULL REFERENCES data_backup_jobs(id) ON DELETE CASCADE,
    page INTEGER NOT NULL CHECK (page >= 0),
    entries JSONB NOT NULL,
    PRIMARY KEY (job_id, page)
);

