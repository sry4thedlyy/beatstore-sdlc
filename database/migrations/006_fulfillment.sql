CREATE TABLE licenses (
    order_id uuid PRIMARY KEY REFERENCES orders(id),
    number text NOT NULL UNIQUE,
    status text NOT NULL CHECK (status IN ('preparing', 'ready', 'error')),
    storage_key text UNIQUE,
    issued_at timestamptz,
    CHECK ((status='ready') = (storage_key IS NOT NULL AND issued_at IS NOT NULL))
);

CREATE TABLE download_grants (
    token_hash text PRIMARY KEY CHECK (token_hash ~ '^[a-f0-9]{64}$'),
    order_id uuid NOT NULL REFERENCES orders(id),
    file_id uuid,
    expires_at timestamptz NOT NULL,
    FOREIGN KEY (order_id, file_id) REFERENCES order_files(order_id, file_id)
);
CREATE INDEX download_grants_expiry ON download_grants(expires_at);
