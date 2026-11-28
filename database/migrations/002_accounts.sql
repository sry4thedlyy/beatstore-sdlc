CREATE TABLE accounts (
    id uuid PRIMARY KEY,
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
    email text COLLATE "C" NOT NULL UNIQUE
        CHECK (email = lower(email) AND char_length(email) <= 254 AND email ~ '^[^[:space:]@]+@[^[:space:]@]+$'),
    password_hash text NOT NULL CHECK (password_hash ~ '^scrypt-v1:[0-9a-f]{32}:[0-9a-f]{128}$'),
    role text NOT NULL DEFAULT 'buyer' CHECK (role IN ('buyer', 'admin')),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE account_sessions (
    token_hash text PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL
);

CREATE INDEX account_sessions_owner ON account_sessions (account_id);
CREATE INDEX account_sessions_expiry ON account_sessions (expires_at);
