CREATE TABLE payment_attempts (
    order_id uuid PRIMARY KEY REFERENCES orders(id),
    provider_id text UNIQUE,
    return_url text NOT NULL,
    confirmation_url text,
    started_at timestamptz NOT NULL DEFAULT now(),
    checked_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX payment_attempts_checked ON payment_attempts (checked_at);
