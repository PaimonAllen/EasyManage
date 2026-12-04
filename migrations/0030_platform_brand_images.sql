SET LOCAL lock_timeout = '2s';

CREATE TABLE platform_brand_images (
    slot TEXT PRIMARY KEY CHECK (slot IN ('logo', 'title')),
    version UUID NOT NULL,
    png BYTEA NOT NULL CHECK (octet_length(png) BETWEEN 1 AND 262144)
);
