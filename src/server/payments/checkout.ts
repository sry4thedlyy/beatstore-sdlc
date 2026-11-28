import type pg from 'pg';
import type { Order } from '../../shared/orders.js';

export type PaymentChoice = 'succeeded' | 'declined' | 'canceled';
type PaymentResult = 'pending' | 'expired' | PaymentChoice;

interface CheckoutRow {
  id: string;
  title: string;
  status: Order['status'];
  kind: Order['kind'];
  price: string;
  currency: 'RUB';
  expired: boolean;
  started: boolean;
  result: PaymentResult | null;
  amount: string | null;
  paymentCurrency: string | null;
  decidedAt: Date | null;
}

export class CheckoutError extends Error {
  constructor(message: string, readonly status: 404 | 409 | 503) { super(message); }
}

export const checkoutWindowMinutes = 30;
const paymentPath = (id: string) => '/checkout/' + id;
const select = `SELECT o.id, o.product_title AS title, o.status, o.kind, o.price::text, o.currency,
  o.created_at + make_interval(mins => $3) <= clock_timestamp() AS expired,
  a.order_id IS NOT NULL AS started, a.simulated_result AS result, a.simulated_amount::text AS amount,
  a.simulated_currency AS "paymentCurrency", a.decided_at AS "decidedAt"
  FROM orders o LEFT JOIN payment_attempts a ON a.order_id=o.id`;

function paymentView(order: CheckoutRow) {
  return {
    status: order.status,
    result: order.result,
    confirmationUrl: order.status === 'pending' && order.result === 'pending' && !order.expired ? paymentPath(order.id) : null,
  };
}

export class Checkout {
  constructor(private readonly pool: pg.Pool) {}

  private async read(db: pg.Pool | pg.PoolClient, id: string, accountId?: string) {
    const { rows } = await db.query<CheckoutRow>(
      `${select} WHERE o.id=$1 AND ($2::uuid IS NULL OR o.account_id=$2)`, [id, accountId ?? null, checkoutWindowMinutes],
    );
    if (!rows[0]) throw new CheckoutError('Заказ не найден.', 404);
    return rows[0];
  }

  private async locked<T>(id: string, accountId: string | undefined, action: (client: pg.PoolClient, order: CheckoutRow) => Promise<T>) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Lock in the same order as product editing and order creation.
      await client.query(`SELECT p.id FROM products p JOIN orders o ON o.product_id=p.id
        WHERE o.id=$1 AND ($2::uuid IS NULL OR o.account_id=$2) FOR UPDATE OF p`, [id, accountId ?? null]);
      const value = await action(client, await this.read(client, id, accountId));
      await client.query('COMMIT');
      return value;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  }

  async begin(id: string, accountId: string) {
    return this.locked(id, accountId, async (client, order) => {
      if (order.status !== 'pending') return paymentView(order);
      if (order.started && !order.result) {
        throw new CheckoutError('Это заказ старого платёжного режима. Его исход требует проверки.', 409);
      }
      if (!order.started && !order.expired) {
        await client.query(`
          INSERT INTO payment_attempts (order_id, return_url, simulated_result, simulated_amount, simulated_currency)
          VALUES ($1, $2, 'pending', $3, $4)`, [id, '/profile?order=' + id, order.price, order.currency]);
        return paymentView(await this.read(client, id, accountId));
      }
      return this.apply(client, order);
    });
  }

  async details(id: string, accountId: string) {
    const order = await this.read(this.pool, id, accountId);
    if (!order.result) throw new CheckoutError('Учебный платёж не найден.', 404);
    return { id, title: order.title, kind: order.kind, price: order.price, currency: order.currency,
      status: order.status, result: order.result, expired: order.expired };
  }

  async simulate(id: string, accountId: string, choice: PaymentChoice) {
    // Store the simulator response before reconciling. The background worker can recover a dropped response.
    await this.locked(id, accountId, async (client, order) => {
      if (!order.result) throw new CheckoutError('Сначала откройте учебный платёж.', 409);
      if (order.status !== 'pending' || order.result !== 'pending') return;
      await client.query(`
        UPDATE payment_attempts SET simulated_result=$2, decided_at=now() WHERE order_id=$1`,
      [id, order.expired ? 'expired' : choice]);
    });
    return this.refresh(id, accountId);
  }

  refresh(id: string, accountId?: string) {
    return this.locked(id, accountId, (client, order) => this.apply(client, order));
  }

  private async apply(client: pg.PoolClient, order: CheckoutRow) {
    if (order.status !== 'pending') return paymentView(order);
    if (order.started && !order.result) {
      throw new CheckoutError('Это заказ старого платёжного режима. Его исход требует проверки.', 409);
    }
    if (order.result && (order.amount !== order.price || order.paymentCurrency !== order.currency)) {
      throw new CheckoutError('Сумма или валюта платежа не совпадает с заказом.', 503);
    }
    if (order.result === 'succeeded') {
      await client.query("UPDATE orders SET status='paid', paid_at=$2 WHERE id=$1", [order.id, order.decidedAt]);
      if (order.kind === 'exclusive') {
        await client.query(`UPDATE products SET exclusive_sold_at=$2
          WHERE id=(SELECT product_id FROM orders WHERE id=$1)`, [order.id, order.decidedAt]);
      }
    } else if (order.expired || (order.result && order.result !== 'pending')) {
      if (order.result === 'pending') {
        await client.query("UPDATE payment_attempts SET simulated_result='expired', decided_at=now() WHERE order_id=$1", [order.id]);
      }
      await client.query("UPDATE orders SET status='canceled' WHERE id=$1", [order.id]);
    }
    return paymentView(await this.read(client, order.id));
  }

  async reconcile() {
    const { rows } = await this.pool.query<{ id: string }>(`
      SELECT o.id FROM orders o LEFT JOIN payment_attempts a ON a.order_id=o.id
      WHERE o.status='pending' AND (a.simulated_result IN ('succeeded','declined','canceled','expired')
        OR ((a.order_id IS NULL OR a.simulated_result='pending')
          AND o.created_at + make_interval(mins => $1) <= now()))
      ORDER BY o.created_at LIMIT 20`, [checkoutWindowMinutes]);
    for (const { id } of rows) {
      try { await this.refresh(id); }
      catch (error) { if (!(error instanceof CheckoutError)) throw error; }
    }
  }
}
