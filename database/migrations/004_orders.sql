ALTER TABLE products ADD COLUMN exclusive_sold_at timestamptz;

CREATE TABLE orders (
    id uuid PRIMARY KEY,
    account_id uuid NOT NULL REFERENCES accounts(id),
    request_key uuid NOT NULL,
    product_id uuid NOT NULL REFERENCES products(id),
    variant_id uuid NOT NULL,
    kind text NOT NULL,
    buyer_name text NOT NULL,
    product_title text NOT NULL,
    price numeric(12,2) NOT NULL CHECK (price > 0),
    currency char(3) NOT NULL CHECK (currency = 'RUB'),
    terms text NOT NULL,
    terms_version varchar(80) NOT NULL,
    template_version varchar(80) NOT NULL,
    template_title text NOT NULL,
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'canceled')),
    created_at timestamptz NOT NULL DEFAULT now(),
    paid_at timestamptz,
    CHECK ((status = 'paid') = (paid_at IS NOT NULL)),
    FOREIGN KEY (variant_id, product_id) REFERENCES purchase_variants(id, product_id),
    FOREIGN KEY (kind, template_version) REFERENCES license_templates(kind, version),
    UNIQUE (account_id, request_key),
    UNIQUE (id, product_id)
);

CREATE INDEX orders_account ON orders(account_id, created_at DESC);
CREATE INDEX orders_pending_product ON orders(product_id, kind) WHERE status='pending';
CREATE UNIQUE INDEX orders_one_exclusive ON orders(product_id)
    WHERE kind='exclusive' AND status IN ('pending', 'paid');

CREATE TABLE order_files (
    order_id uuid NOT NULL,
    product_id uuid NOT NULL,
    file_id uuid NOT NULL,
    purpose text NOT NULL DEFAULT 'primary' CHECK (purpose='primary'),
    PRIMARY KEY (order_id, file_id),
    FOREIGN KEY (order_id, product_id) REFERENCES orders(id, product_id),
    FOREIGN KEY (file_id, product_id, purpose) REFERENCES product_files(id, product_id, purpose)
);

CREATE FUNCTION protect_order_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF (to_jsonb(NEW) - 'status' - 'paid_at') IS DISTINCT FROM (to_jsonb(OLD) - 'status' - 'paid_at')
        OR (OLD.status <> 'pending' AND (NEW.status, NEW.paid_at) IS DISTINCT FROM (OLD.status, OLD.paid_at))
    THEN
        RAISE EXCEPTION 'Order snapshot and final state are immutable' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER immutable_order BEFORE UPDATE ON orders
    FOR EACH ROW EXECUTE FUNCTION protect_order_snapshot();
CREATE TRIGGER immutable_order_file BEFORE UPDATE ON order_files
    FOR EACH ROW EXECUTE FUNCTION protect_file_version();
