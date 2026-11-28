import type pg from 'pg';
import type { Order } from '../../shared/orders.js';
import type { Payment, PaymentProvider } from './yookassa.js';

interface CheckoutRow {
  id: string;
  status: Order['status'];
  kind: Order['kind'];
  price: string;
  createdAt: Date;
  startedAt: Date | null;
  providerId: string | null;
  returnUrl: string | null;
  confirmationUrl: string | null;
}

export class CheckoutError extends Error {
  constructor(message: string, readonly status: 404 | 409 | 503) { super(message); }
}

const unavailable = () => new CheckoutError('Результат платежа пока неизвестен. Проверьте статус позже.', 503);
const notFound = () => new CheckoutError('Заказ не найден.', 404);
const maxWait = 30 * 60_000;
// The provider retains the create idempotency key for 24 hours. Leave a margin for clock skew.
const retryFor = 23 * 60 * 60_000;
const select = `SELECT o.id, o.status, o.kind, o.price::text, o.created_at AS "createdAt",
       a.started_at AS "startedAt", a.provider_id AS "providerId", a.return_url AS "returnUrl",
       a.confirmation_url AS "confirmationUrl"
  FROM orders o LEFT JOIN payment_attempts a ON a.order_id=o.id`;

function paymentView(order: CheckoutRow) {
  return {
    status: order.status,
    confirmationUrl: order.status === 'pending' ? order.confirmationUrl : null,
  };
}

export class Checkout {
  constructor(
    private readonly pool: pg.Pool,
    private readonly provider: PaymentProvider | undefined,
    private readonly origin: URL,
  ) {}

  get enabled() { return !!this.provider; }

  private async transaction<T>(action: (client: pg.PoolClient) => Promise<T>) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const value = await action(client);
      await client.query('COMMIT');
      return value;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  private async read(id: string, accountId?: string, db: pg.Pool | pg.PoolClient = this.pool) {
    const result = await db.query<CheckoutRow>(
      `${select} WHERE o.id=$1 AND ($2::uuid IS NULL OR o.account_id=$2)`, [id, accountId ?? null],
    );
    if (!result.rows[0]) throw notFound();
    return result.rows[0];
  }

  private async lockProduct(client: pg.PoolClient, orderId: string) {
    await client.query('SELECT p.id FROM products p JOIN orders o ON o.product_id=p.id WHERE o.id=$1 FOR UPDATE OF p', [orderId]);
  }

  private async apply(payment: Payment, orderId: string) {
    return this.transaction(async client => {
      await this.lockProduct(client, orderId);
      await client.query('SELECT id FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
      const order = await this.read(orderId, undefined, client);
      if (!order.startedAt || payment.orderId !== order.id || payment.amount !== order.price ||
          payment.currency !== 'RUB' || (order.providerId && order.providerId !== payment.id) ||
          (payment.status === 'succeeded' && !payment.paid)) throw unavailable();
      if (order.status !== 'pending') return paymentView(order);
      await client.query(`
        UPDATE payment_attempts SET provider_id=$1, confirmation_url=COALESCE($2, confirmation_url), checked_at=now()
        WHERE order_id=$3`, [payment.id, payment.confirmationUrl ?? null, orderId]);
      if (payment.status === 'succeeded') {
        await client.query("UPDATE orders SET status='paid', paid_at=now() WHERE id=$1", [orderId]);
        if (order.kind === 'exclusive') {
          await client.query(`UPDATE products SET exclusive_sold_at=now()
            WHERE id=(SELECT product_id FROM orders WHERE id=$1)`, [orderId]);
        }
      }
      if (payment.status === 'canceled') {
        await client.query("UPDATE orders SET status='canceled' WHERE id=$1", [orderId]);
      }
      return paymentView(await this.read(orderId, undefined, client));
    });
  }

  async begin(id: string, accountId: string) {
    const provider = this.provider;
    if (!provider) throw new CheckoutError('Тестовая оплата пока не настроена.', 503);
    const order = await this.transaction(async client => {
      await client.query('SELECT id FROM orders WHERE id=$1 AND account_id=$2 FOR UPDATE', [id, accountId]);
      const current = await this.read(id, accountId, client);
      if (current.status !== 'pending' || current.startedAt) return current;
      if (Date.now() - current.createdAt.getTime() >= maxWait) {
        throw new CheckoutError('Время оформления истекло. Создайте новый заказ.', 409);
      }
      const returnUrl = new URL('/profile', this.origin);
      returnUrl.searchParams.set('order', id);
      await client.query('INSERT INTO payment_attempts (order_id, return_url) VALUES ($1,$2)', [id, returnUrl.href]);
      return this.read(id, accountId, client);
    });
    if (order.status !== 'pending') return paymentView(order);
    if (order.providerId) return this.refresh(id, accountId);
    if (!order.startedAt || !order.returnUrl || Date.now() - order.startedAt.getTime() >= retryFor) throw unavailable();
    return this.apply(await this.providerCall(() => provider.create({
      id, price: order.price, returnUrl: order.returnUrl!,
    })), id);
  }

  async refresh(id: string, accountId?: string) {
    const order = await this.read(id, accountId);
    if (order.status !== 'pending') return paymentView(order);
    if (!order.startedAt) {
      if (Date.now() - order.createdAt.getTime() < maxWait) return paymentView(order);
      return this.cancelUnstarted(id);
    }
    const provider = this.provider;
    if (!provider || !order.providerId) throw unavailable();
    await this.pool.query('UPDATE payment_attempts SET checked_at=now() WHERE order_id=$1', [id]);
    const payment = await this.providerCall(() => provider.get(order.providerId!));
    if (payment.status === 'waiting_for_capture' && Date.now() - order.createdAt.getTime() >= maxWait) {
      if (payment.id !== order.providerId || payment.orderId !== id ||
          payment.amount !== order.price || payment.currency !== 'RUB') throw unavailable();
      return this.apply(await this.providerCall(() => provider.cancel(payment.id, id)), id);
    }
    return this.apply(payment, id);
  }

  private async cancelUnstarted(id: string) {
    return this.transaction(async client => {
      await this.lockProduct(client, id);
      await client.query('SELECT id FROM orders WHERE id=$1 FOR UPDATE', [id]);
      const current = await this.read(id, undefined, client);
      if (!current.startedAt && current.status === 'pending') {
        await client.query("UPDATE orders SET status='canceled' WHERE id=$1", [id]);
      }
      return paymentView(await this.read(id, undefined, client));
    });
  }

  async acceptNotification(paymentId: string) {
    if (!this.provider) throw unavailable();
    const payment = await this.providerCall(() => this.provider!.get(paymentId));
    if (payment.id !== paymentId || !/^[a-f0-9-]{36}$/i.test(payment.orderId)) throw unavailable();
    await this.apply(payment, payment.orderId);
  }

  async reconcile() {
    const { rows } = await this.pool.query<{ id: string }>(`
      SELECT o.id FROM orders o LEFT JOIN payment_attempts a ON a.order_id=o.id
      WHERE o.status='pending' AND ((a.order_id IS NULL AND now()-o.created_at >= interval '30 minutes')
        OR (a.provider_id IS NOT NULL AND now()-a.checked_at >= interval '1 minute'))
      ORDER BY COALESCE(a.checked_at,o.created_at) LIMIT 20`);
    let verified = 0;
    for (const { id } of rows) {
      try { await this.refresh(id); verified++; }
      catch (error) {
        if (!(error instanceof CheckoutError)) throw error;
      }
    }
    return { checked: rows.length, verified };
  }

  private async providerCall(action: () => Promise<Payment>) {
    try { return await action(); }
    catch { throw unavailable(); }
  }
}
