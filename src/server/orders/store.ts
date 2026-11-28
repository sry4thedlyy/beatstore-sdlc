import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { VariantKind } from '../../shared/catalog.js';
import type { Order } from '../../shared/orders.js';
import { getProduct } from '../catalog/repository.js';

export interface OrderSelection {
  productId: string;
  kind: VariantKind;
  price: string;
  templateVersion: string;
  termsVersion: string;
  requestKey: string;
}

export class OrderConflict extends Error {}

const columns = `id, product_title AS "productTitle", kind, price::text, currency, status,
  created_at AS "createdAt", paid_at AS "paidAt"`;

async function existingOrder(db: pg.PoolClient, accountId: string, selection: OrderSelection) {
  const result = await db.query<Order & { matches: boolean }>(`
    SELECT ${columns}, (product_id=$3 AND kind=$4 AND price::text=$5
      AND template_version=$6 AND terms_version=$7) AS matches
    FROM orders WHERE account_id=$1 AND request_key=$2`,
  [accountId, selection.requestKey, selection.productId, selection.kind, selection.price, selection.templateVersion, selection.termsVersion]);
  if (!result.rows[0]) return undefined;
  const { matches, ...order } = result.rows[0];
  if (!matches) throw new OrderConflict('Этот ключ уже использован для другого заказа.');
  return order;
}

export async function placeOrder(pool: pg.Pool, accountId: string, selection: OrderSelection): Promise<Order> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const previous = await existingOrder(client, accountId, selection);
    if (previous) {
      await client.query('COMMIT');
      return previous;
    }
    // Every writer that changes availability or replaces a current variant locks this product first.
    const locked = await client.query<{ slug: string; exclusive_sold_at: Date | null }>(
      'SELECT slug, exclusive_sold_at FROM products WHERE id=$1 FOR UPDATE', [selection.productId],
    );
    const record = locked.rows[0];
    const repeated = await existingOrder(client, accountId, selection);
    if (repeated) {
      await client.query('COMMIT');
      return repeated;
    }
    if (!record || record.exclusive_sold_at) throw new OrderConflict('Товар недоступен для заказа.');
    const product = await getProduct(client, record.slug);
    const variant = product?.variants.find(item => item.kind === selection.kind);
    if (!variant) throw new OrderConflict('Этот вариант больше недоступен.');
    if (variant.price !== selection.price || variant.templateVersion !== selection.templateVersion || variant.termsVersion !== selection.termsVersion) {
      throw new OrderConflict('Цена или условия изменились. Обновите карточку перед оформлением.');
    }
    const conflict = await client.query(`
      SELECT 1 FROM orders WHERE product_id=$1 AND status='pending'
        AND (kind='exclusive' OR $2='exclusive') LIMIT 1`, [selection.productId, selection.kind]);
    if (conflict.rowCount) throw new OrderConflict('У товара есть заказ с незавершённой оплатой. Этот вариант пока недоступен.');

    const result = await client.query<Order>(`
      INSERT INTO orders (id, account_id, request_key, product_id, variant_id, kind, buyer_name,
        product_title, price, currency, terms, terms_version, template_version, template_title)
      SELECT $1, a.id, $3, p.id, v.id, v.kind, a.name, p.title, v.price, v.currency, v.terms,
        v.terms_version, v.template_version, t.title
      FROM products p JOIN purchase_variants v ON v.product_id=p.id
      JOIN license_templates t ON t.kind=v.kind AND t.version=v.template_version AND t.terms_version=v.terms_version
      JOIN accounts a ON a.id=$2 AND a.role='buyer'
      WHERE p.id=$4 AND v.kind=$5
      ON CONFLICT (account_id, request_key) DO NOTHING
      RETURNING ${columns}`, [randomUUID(), accountId, selection.requestKey, selection.productId, selection.kind]);
    const inserted = result.rows[0];
    if (!inserted) {
      const duplicate = await existingOrder(client, accountId, selection);
      if (!duplicate) throw new OrderConflict('Не удалось зафиксировать заказ. Проверьте доступность варианта.');
      await client.query('COMMIT');
      return duplicate;
    }
    const files = await client.query(`
      INSERT INTO order_files (order_id, product_id, file_id)
      SELECT o.id, o.product_id, vf.file_id FROM orders o
      JOIN variant_files vf ON vf.variant_id=o.variant_id WHERE o.id=$1`, [inserted.id]);
    if (files.rowCount !== 1) throw new OrderConflict('Комплект ещё не готов для заказа.');
    await client.query('COMMIT');
    return inserted;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function buyerOrders(pool: pg.Pool, accountId: string) {
  const result = await pool.query<Order>(`SELECT ${columns} FROM orders WHERE account_id=$1 ORDER BY created_at DESC, id`, [accountId]);
  return result.rows;
}
