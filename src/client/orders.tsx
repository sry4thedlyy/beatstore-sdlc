import { useEffect, useState } from 'react';
import type { Account } from '../shared/accounts';
import type { Product, Variant, VariantKind } from '../shared/catalog';
import type { Order } from '../shared/orders';
import { Icon, money } from './ui';

type PaymentResult = { status: Order['status']; confirmationUrl: string | null };
const statuses = { pending: 'Ожидает оплаты', paid: 'Оплачен', canceled: 'Отменён' };
const labels: Record<VariantKind, string> = {
  mp3: 'MP3 лизинг', wav: 'WAV лизинг', trackout: 'Trackout', exclusive: 'Exclusive', drumkit: 'Драмкит',
};

async function request<T>(suffix: string, body?: object, base = '/api/orders') {
  const response = await fetch(base + suffix, body ? {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Beatstore-Request': '1' },
    body: JSON.stringify(body),
  } : undefined);
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || 'Не удалось получить заказ.');
  return payload as T;
}

type Delivery = { license: { number: string | null; status: 'preparing' | 'ready' | 'error' }; files: { id: string; name: string }[] };
function Downloads({ id }: { id: string }) {
  const base = '/api/fulfillment';
  const [details, setDetails] = useState<Delivery>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [attempt, refresh] = useState(0);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const result = await request<Delivery>(`/orders/${id}`, undefined, base);
        if (!active) return;
        setDetails(result);
        setError('');
        if (result.license.status === 'preparing') timer = setTimeout(load, 5000);
      } catch (failure) {
        if (active) setError(failure instanceof Error ? failure.message : 'Не удалось загрузить комплект.');
      }
    };
    void load();
    return () => { active = false; clearTimeout(timer); };
  }, [id, attempt]);

  async function download(fileId: string | null) {
    setError('');
    try {
      const grant = await request<{ url: string }>(`/orders/${id}/grants`, { fileId }, base);
      window.location.assign(grant.url);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Файл недоступен.');
    }
  }

  async function retry() {
    setBusy(true);
    setError('');
    try {
      await request(`/orders/${id}/license`, {}, base);
      refresh(n => n + 1);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Не удалось сформировать лицензию.');
    } finally { setBusy(false); }
  }

  return <div className="order-downloads">
    {error && <p className="account-feedback error" role="alert">{error}</p>}
    {!details ? <button className="account-signout" onClick={() => refresh(n => n + 1)}>Проверить готовность файлов</button> : <>
      {details.files.map(file => <button className="account-signout" key={file.id} onClick={() => void download(file.id)}>Скачать {file.name}</button>)}
      {details.license.status === 'ready' && <button className="account-signout" onClick={() => void download(null)}>Скачать PDF-лицензию</button>}
      {details.license.status === 'preparing' && <p>PDF-лицензия готовится.</p>}
      {details.license.status === 'error' && <button className="account-signout" disabled={busy} onClick={() => void retry()}>Повторить формирование PDF</button>}
    </>}
  </div>;
}

export function OrderButton({ product, variant, account }: { product: Product; variant: Variant; account: Account }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  async function checkout() {
    setPending(true);
    setError('');
    const storageKey = `checkout:${account.id}:${product.id}:${variant.kind}:${variant.price}:${variant.termsVersion}:${variant.templateVersion}`;
    try {
      const key = sessionStorage.getItem(storageKey) || crypto.randomUUID();
      sessionStorage.setItem(storageKey, key);
      const { order } = await request<{ order: Order }>('', {
        productId: product.id, kind: variant.kind, price: variant.price, termsVersion: variant.termsVersion,
        templateVersion: variant.templateVersion, requestKey: key,
      });
      // The order is already visible in the profile if we lose the payment response.
      try {
        const payment = await request<PaymentResult>(`/${order.id}/payment`, {});
        if (payment.status !== 'pending' || payment.confirmationUrl) sessionStorage.removeItem(storageKey);
        window.location.assign(payment.confirmationUrl ?? `/profile?order=${order.id}`);
      } catch {
        window.location.assign(`/profile?order=${order.id}`);
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Не удалось оформить заказ.');
      setPending(false);
    }
  }
  return <div className="order-action">
    <button className="button" type="button" disabled={pending} onClick={() => void checkout()}>
      {pending ? 'Оформляем…' : 'Перейти к тестовой оплате'} <Icon name="arrow" size={17} />
    </button>
    {error && <p className="account-feedback error" role="alert">{error}</p>}
  </div>;
}

function OrderRow({ order, enabled, returned }: { order: Order; enabled: boolean; returned: boolean }) {
  const [status, setStatus] = useState(order.status);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState(false);
  async function update(action: 'payment' | 'refresh') {
    setError('');
    setNotice(false);
    setBusy(true);
    try {
      const result = await request<PaymentResult>(`/${order.id}/${action}`, {});
      setStatus(result.status);
      if (action === 'payment' && result.confirmationUrl) {
        window.location.assign(result.confirmationUrl);
      } else if (result.status === 'pending') {
        setNotice(true);
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Не удалось проверить платёж.');
    } finally {
      setBusy(false);
    }
  }
  return <li className="order-row">
    <h3>{order.productTitle} <span>{labels[order.kind]}</span></h3>
    <p>{money(order.price)} · {new Date(order.createdAt).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })}</p>
    <p role="status">{statuses[status]}</p>
    {notice && <p className="account-hint">ЮKassa пока не подтвердила оплату.</p>}
    {error && <p className="account-feedback error" role="alert">{error}</p>}
    {status === 'pending' && enabled && <div className="order-buttons">
      <button className="button" disabled={busy} onClick={() => void update('payment')}>Продолжить оплату</button>
      <button className="account-signout" disabled={busy} autoFocus={returned} onClick={() => void update('refresh')}>Проверить статус</button>
    </div>}
    {status === 'paid' && <Downloads id={order.id} />}
  </li>;
}

export function OrderHistory() {
  const [orders, setOrders] = useState<Order[]>();
  const [enabled, setEnabled] = useState(false);
  const [error, setError] = useState('');
  const [attempt, retry] = useState(0);
  const returned = new URLSearchParams(location.search).get('order');
  useEffect(() => {
    let active = true;
    Promise.all([request<{ orders: Order[] }>(''), request<{ testPayment: boolean }>('/availability')])
      .then(([history, payment]) => {
        if (active) { setOrders(history.orders); setEnabled(payment.testPayment); setError(''); }
      })
      .catch(() => { if (active) setError('Не удалось загрузить историю покупок.'); });
    return () => { active = false; };
  }, [attempt]);
  return <section className="order-history" aria-labelledby="orders-title">
    <h2 id="orders-title">История покупок</h2>
    {error ? <div role="alert"><p>{error}</p><button className="account-signout" onClick={() => retry(n => n + 1)}>Повторить</button></div>
      : !orders ? <p>Загружаем историю…</p>
        : orders.length === 0 ? <p>Заказов пока нет.</p>
          : <ul>{orders.map(order => <OrderRow key={order.id} order={order} enabled={enabled} returned={returned === order.id} />)}</ul>}
  </section>;
}
