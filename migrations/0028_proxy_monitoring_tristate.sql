-- Bulk commands set every child; later individual changes override that choice.
SET LOCAL lock_timeout='2s';
DO $migration$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_attribute
        WHERE attrelid='proxy_lab_monitoring'::regclass
          AND attname='default_enabled' AND NOT attisdropped
    ) THEN
        ALTER TABLE proxy_lab_monitoring ADD COLUMN default_enabled BOOLEAN NOT NULL DEFAULT TRUE;
        UPDATE proxy_lab_monitoring SET default_enabled=enabled;
    END IF;
END
$migration$;
-- Preserve the old effective pause instead of accidentally starting saved choices.
UPDATE proxy_lab_profiles SET enabled=FALSE,updated_at=NOW()
 WHERE NOT (SELECT enabled FROM proxy_lab_monitoring WHERE singleton);
UPDATE proxy_lab_monitoring SET local_enabled=local_enabled AND enabled;
UPDATE proxy_lab_monitoring SET
 enabled=local_enabled OR EXISTS(SELECT 1 FROM proxy_lab_profiles WHERE enabled),
 revision=revision+1,global_epoch=global_epoch+1,local_epoch=local_epoch+1,updated_at=NOW();
