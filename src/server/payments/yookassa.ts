export type PaymentStatus = 'pending' | 'waiting_for_capture' | 'succeeded' | 'canceled';

export interface Payment {
  id: string;
  orderId: string;
  status: PaymentStatus;
  paid: boolean;
  amount: string;
  currency: string;
  confirmationUrl?: string;
}

export interface PaymentProvider {
  create(order: { id: string; price: string; returnUrl: string }): Promise<Payment>;
  get(id: string): Promise<Payment>;
  cancel(id: string, orderId: string): Promise<Payment>;
}

const statusValues = new Set(['pending', 'waiting_for_capture', 'succeeded', 'canceled']);
export const providerIdPattern = /^[a-zA-Z0-9_-]{1,64}$/;

function record(input: unknown) {
  return input !== null && typeof input === 'object' ? input as Record<string, unknown> : undefined;
}

function safeConfirmation(value: unknown) {
  if (typeof value !== 'string') return undefined;
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return undefined;
  const allowed = ['yookassa.ru', 'yoomoney.ru'];
  if (allowed.some(domain => url.hostname === domain || url.hostname.endsWith('.' + domain))) return url.href;
  return undefined;
}

export class YooKassa implements PaymentProvider {
  private readonly auth: string;

  constructor(shop: string, secret: string, private readonly send: typeof fetch = fetch) {
    if (!/^\d+$/.test(shop) || !/^test_\S+$/.test(secret)) throw new Error('Ожидаются реквизиты тестового магазина ЮKassa.');
    this.auth = 'Basic ' + Buffer.from(shop + ':' + secret).toString('base64');
  }

  private async call(path: string, body?: object, key?: string): Promise<Payment> {
    const headers: Record<string, string> = { Authorization: this.auth };
    if (body && key) {
      headers['Content-Type'] = 'application/json';
      headers['Idempotence-Key'] = key;
    }
    const response = await this.send('https://api.yookassa.ru/v3/payments' + path, {
      method: body ? 'POST' : 'GET', headers,
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error('ЮKassa не подтвердила результат запроса.');
    const value = record(await response.json());
    const amount = record(value?.amount);
    const orderId = record(value?.metadata)?.order_id;
    if (value?.test !== true || typeof value.id !== 'string' || !providerIdPattern.test(value.id) ||
        typeof value.status !== 'string' || !statusValues.has(value.status) || typeof value.paid !== 'boolean' ||
        typeof orderId !== 'string' || typeof amount?.value !== 'string' || typeof amount.currency !== 'string') {
      throw new Error('ЮKassa вернула неподходящий ответ тестового платежа.');
    }
    return {
      id: value.id, orderId, status: value.status as PaymentStatus, paid: value.paid,
      amount: amount.value, currency: amount.currency,
      confirmationUrl: safeConfirmation(record(value.confirmation)?.confirmation_url),
    };
  }

  create(order: { id: string; price: string; returnUrl: string }) {
    return this.call('', {
      amount: { value: order.price, currency: 'RUB' },
      capture: true,
      confirmation: { type: 'redirect', return_url: order.returnUrl },
      description: 'Учебный заказ Beatstore ' + order.id,
      metadata: { order_id: order.id },
    }, order.id);
  }

  get(id: string) {
    if (!providerIdPattern.test(id)) throw new Error('Некорректный идентификатор платежа.');
    return this.call('/' + id);
  }

  cancel(id: string, orderId: string) {
    if (!providerIdPattern.test(id)) throw new Error('Некорректный идентификатор платежа.');
    return this.call('/' + id + '/cancel', {}, 'cancel-' + orderId);
  }
}
