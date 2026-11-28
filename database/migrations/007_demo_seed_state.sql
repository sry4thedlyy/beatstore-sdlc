CREATE TABLE demo_seed_state (
    slug varchar(120) PRIMARY KEY
);

INSERT INTO demo_seed_state (slug)
SELECT p.slug FROM products p
WHERE EXISTS (
    SELECT 1 FROM product_files f
    WHERE f.product_id=p.id AND f.storage_key LIKE 'public/demo-v1/%'
);
