ALTER TABLE payment_attempts
    ADD COLUMN simulated_result text CHECK (simulated_result IN ('pending', 'succeeded', 'declined', 'canceled', 'expired')),
    ADD COLUMN simulated_amount numeric(12,2) CHECK (simulated_amount > 0),
    ADD COLUMN simulated_currency char(3) CHECK (simulated_currency = 'RUB'),
    ADD COLUMN decided_at timestamptz,
    ADD CHECK (
        (simulated_result IS NULL AND simulated_amount IS NULL AND simulated_currency IS NULL AND decided_at IS NULL)
        OR (simulated_result IS NOT NULL AND simulated_amount IS NOT NULL AND simulated_currency IS NOT NULL
            AND ((simulated_result = 'pending') = (decided_at IS NULL)))
    );
