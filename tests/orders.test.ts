import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { once } from 'node:events';
import type { Server } from 'node:http';
import path from 'node:path';
import { AccountStore } from '../src/server/accounts/store.js';
import { hashPassword } from '../src/server/accounts/credentials.js';
import { buyerOrders, OrderConflict, placeOrder, type OrderSelection } from '../src/server/orders/store.js';
import { getProduct } from '../src/server/catalog/repository.js';
import { createApp } from '../src/server/app.js';
import { config } from '../src/server/config.js';
import { seedCatalog } from '../src/server/demo/seed.js';
import { isolatedDatabase } from './helpers/database.js';
import type { VariantKind } from '../src/shared/catalog.js';
import { Checkout, CheckoutError } from '../src/server/payments/checkout.js';
import { YooKassa, type Payment } from '../src/server/payments/yookassa.js';
import { Fulfillment } from '../src/server/fulfillment/store.js';
import { tokenHash } from '../src/server/accounts/store.js';
import { createBackup, restoreBackup } from '../src/server/infrastructure/backup.js';

let db: Awaited<ReturnType<typeof isolatedDatabase>>;
let storage: string;
let server: Server;
let buyer: string;
let other: string;
const email = 'buyer@example.test';
const password = 'Тестовый пароль Beatstore';
const adminEmail = 'operator@example.test';

before(async () => {
  db = await isolatedDatabase();
  await mkdir(config.dataDir, { recursive: true });
  storage = await mkdtemp(path.join(config.dataDir, 'orders-test-'));
  await seedCatalog(db.pool, storage);
  const accounts = new AccountStore(db.pool);
  const hash = await hashPassword(password);
  buyer = (await accounts.create('Первый покупатель', email, hash, 'buyer'))!.id;
  other = (await accounts.create('Другой покупатель', 'other@example.test', hash, 'buyer'))!.id;
  await accounts.create('Оператор', adminEmail, hash, 'admin');
});

after(async () => {
  if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  if (db) await db.close();
  if (storage) {
    assert.equal(path.dirname(storage), config.dataDir);
    assert(path.basename(storage).startsWith('orders-test-'));
    await rm(storage, { recursive: true, force: true });
  }
});

async function selection(slug: string, kind: VariantKind): Promise<OrderSelection> {
  const product = await getProduct(db.pool, slug);
  assert(product);
  const variant = product.variants.find(item => item.kind === kind);
  assert(variant);
  return {
    productId: product.id, kind, price: variant.price, termsVersion: variant.termsVersion,
    templateVersion: variant.templateVersion, requestKey: randomUUID(),
  };
}

test('one submitted key makes one immutable snapshot and rejects different or stale confirmation details', async () => {
  const choice = await selection('night-drive', 'wav');
  const [first, repeated] = await Promise.all([placeOrder(db.pool, buyer, choice), placeOrder(db.pool, buyer, choice)]);
  assert.equal(first.id, repeated.id);
  assert.equal(first.price, '2490.00');
  assert.equal(first.status, 'pending');
  await assert.rejects(placeOrder(db.pool, buyer, { ...choice, kind: 'mp3' }), OrderConflict);
  await db.pool.query("UPDATE purchase_variants SET price=5000, terms='Updated' WHERE product_id=$1 AND kind='wav'", [choice.productId]);
  await assert.rejects(placeOrder(db.pool, buyer, { ...choice, requestKey: randomUUID() }), OrderConflict);
  const snapshot = await db.pool.query(`
    SELECT o.product_title, o.price::text, o.buyer_name, o.terms, o.template_version, f.media_type
    FROM orders o JOIN order_files ofl ON ofl.order_id=o.id JOIN product_files f ON f.id=ofl.file_id WHERE o.id=$1`,
  [first.id]);
  assert.equal(snapshot.rows[0].buyer_name, 'Первый покупатель');
  assert.equal(snapshot.rows[0].price, '2490.00');
  assert.equal(snapshot.rows[0].media_type, 'audio/wav');
  assert.match(snapshot.rows[0].terms, /один WAV-файл/);
  assert.equal(snapshot.rows[0].template_version, choice.templateVersion);
  assert.equal((await buyerOrders(db.pool, other)).length, 0);
});

test('parallel leases are allowed and prevent a new exclusive order', async () => {
  const mp3 = await selection('amber-hour', 'mp3');
  const wav = await selection('amber-hour', 'wav');
  const exclusive = await selection('amber-hour', 'exclusive');
  const result = await Promise.all([placeOrder(db.pool, buyer, mp3), placeOrder(db.pool, other, wav)]);
  assert.notEqual(result[0].id, result[1].id);
  await assert.rejects(placeOrder(db.pool, buyer, exclusive), OrderConflict);
});

test('only one concurrent exclusive is admitted and it blocks ordinary orders until canceled', async () => {
  const first = await selection('glacier', 'exclusive');
  const second = { ...first, requestKey: randomUUID() };
  const result = await Promise.allSettled([placeOrder(db.pool, buyer, first), placeOrder(db.pool, other, second)]);
  const accepted = result.filter(item => item.status === 'fulfilled');
  assert.equal(accepted.length, 1);
  const wav = await selection('glacier', 'wav');
  await assert.rejects(placeOrder(db.pool, buyer, wav), OrderConflict);
  await db.pool.query("UPDATE orders SET status='canceled' WHERE id=$1", [accepted[0]!.value.id]);
  assert.equal((await placeOrder(db.pool, buyer, wav)).status, 'pending');
});

test('HTTP requires a buyer session and lists only their own orders', async () => {
  server = createApp(db.pool, storage).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;
  const headers = { 'Content-Type': 'application/json', 'X-Beatstore-Request': '1' };
  assert.equal((await fetch(url + '/api/orders')).status, 401);
  const login = await fetch(url + '/api/account/login', { method: 'POST', headers, body: JSON.stringify({ email, password }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  const choice = await selection('neon-drums', 'drumkit');
  const created = await fetch(url + '/api/orders', { method: 'POST', headers: { ...headers, cookie }, body: JSON.stringify(choice) });
  assert.equal(created.status, 201);
  const response = await fetch(url + '/api/orders', { headers: { cookie } });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert(result.orders.some((order: { kind: string }) => order.kind === 'drumkit'));
  assert(!JSON.stringify(result).includes('storage_key'));
  assert.deepEqual(result.orders.map((order: { id: string }) => order.id), (await buyerOrders(db.pool, buyer)).map(order => order.id));
});

test('test payment retries preserve the key, and only a matching server result settles the order', async () => {
  const choice = await selection('tape-dust', 'drumkit');
  const order = await placeOrder(db.pool, buyer, choice);
  const providerId = randomUUID();
  const creates: string[] = [];
  let simulateTimeout = true;
  let payment: Payment = {
    id: providerId, orderId: order.id, status: 'pending', paid: false,
    amount: order.price, currency: 'RUB', confirmationUrl: 'https://yoomoney.ru/test',
  };
  const checkout = new Checkout(db.pool, {
    create: async ({ id }) => {
      creates.push(id);
      if (simulateTimeout) throw new Error('network timeout');
      return payment;
    },
    get: async () => payment,
    cancel: async () => payment,
  }, new URL('http://127.0.0.1:3000'));
  await assert.rejects(checkout.begin(order.id, buyer), CheckoutError);
  assert.equal((await buyerOrders(db.pool, buyer)).find(row => row.id === order.id)?.status, 'pending');
  simulateTimeout = false;
  assert.equal((await checkout.begin(order.id, buyer)).confirmationUrl, payment.confirmationUrl);
  assert.deepEqual(creates, [order.id, order.id]);
  await assert.rejects(checkout.refresh(order.id, other), { status: 404 });
  payment = { ...payment, status: 'succeeded', paid: true, amount: '0.01' };
  await assert.rejects(checkout.refresh(order.id, buyer), { status: 503 });
  payment = { ...payment, amount: order.price };
  assert.equal((await checkout.refresh(order.id, buyer)).status, 'paid');
  await Promise.all([checkout.acceptNotification(providerId), checkout.acceptNotification(providerId)]);
  const paid = await db.pool.query("SELECT count(*)::int AS count FROM orders WHERE id=$1 AND status='paid'", [order.id]);
  assert.equal(paid.rows[0].count, 1);
});

test('YooKassa sends the stored key, rejects live replies and accepts only HTTPS provider redirects', async () => {
  const id = randomUUID();
  let live = false;
  const provider = new YooKassa('123456', 'test_fixture', async (url, request) => {
    assert.equal(url, 'https://api.yookassa.ru/v3/payments');
    assert.equal(new Headers(request?.headers).get('idempotence-key'), id);
    const body = JSON.parse(String(request?.body));
    assert.deepEqual(body.amount, { value: '1490.00', currency: 'RUB' });
    assert.equal(body.metadata.order_id, id);
    return Response.json({
      id, test: !live, paid: false, status: 'pending', amount: body.amount, metadata: body.metadata,
      confirmation: { type: 'redirect', confirmation_url: 'https://yoomoney.ru.example.test/' },
    });
  });
  const attempt = { id, price: '1490.00', returnUrl: 'http://127.0.0.1:3000/profile' };
  assert.equal((await provider.create(attempt)).confirmationUrl, undefined);
  live = true;
  await assert.rejects(provider.create(attempt));
  assert.throws(() => new YooKassa('123456', 'live_fixture'));
});

test('all five confirmed variants yield their exact file and a PDF, with owner-only expiring access', async () => {
  await db.pool.query("UPDATE orders SET status='canceled' WHERE status='pending'");
  const payments = new Map<string, Payment>();
  const checkout = new Checkout(db.pool, {
    create: async ({ id, price }) => {
      const p: Payment = { id: randomUUID(), orderId: id, status: 'pending', paid: false, amount: price, currency: 'RUB' };
      payments.set(p.id, p);
      return p;
    },
    get: async id => payments.get(id)!,
    cancel: async id => ({ ...payments.get(id)!, status: 'canceled' }),
  }, new URL('http://127.0.0.1:3000'));
  const delivery = new Fulfillment(db.pool, storage);
  const failing = new Fulfillment(db.pool, storage, async () => { throw new Error('fixture write error'); });
  const cases = [
    ['night-drive', 'mp3', '.mp3'], ['night-drive', 'wav', '.wav'],
    ['night-drive', 'trackout', '-trackout.zip'], ['night-drive', 'exclusive', '-project.zip'],
    ['neon-drums', 'drumkit', '.zip'],
  ] as const;
  let priorId: string | undefined;
  for (const [slug, kind, suffix] of cases) {
    const order = await placeOrder(db.pool, buyer, await selection(slug, kind));
    await checkout.begin(order.id, buyer);
    assert.equal(await delivery.details(order.id, buyer), undefined);
    const payment = [...payments.values()].find(p => p.orderId === order.id)!;
    payment.status = 'succeeded';
    payment.paid = true;
    await checkout.acceptNotification(payment.id);
    const details = await delivery.details(order.id, buyer);
    assert.equal(details?.files.length, 1);
    const file = details.files[0];
    assert(file && file.name.endsWith(suffix));
    assert.equal(await delivery.details(order.id, other), undefined);
    if (kind === 'mp3') {
      priorId = order.id;
      const broken = await failing.prepare(order.id);
      assert.equal(broken?.status, 'error');
      assert.equal((await delivery.prepare(order.id))?.number, broken.number);
    }
    const [left, right] = await Promise.all([delivery.prepare(order.id), delivery.prepare(order.id)]);
    assert.equal(left?.status, 'ready');
    assert.deepEqual(left, right);
    const fileToken = await delivery.grant(order.id, buyer, file.id);
    const pdfToken = await delivery.grant(order.id, buyer, null);
    assert(fileToken && pdfToken);
    assert.equal(await delivery.resolveGrant(fileToken, other), undefined);
    assert.equal((await delivery.resolveGrant(fileToken, buyer))?.name, file.name);
    assert.equal((await delivery.resolveGrant(pdfToken, buyer))?.mediaType, 'application/pdf');
    await db.pool.query("UPDATE download_grants SET expires_at=now()-interval '1 second' WHERE token_hash=$1", [tokenHash(pdfToken)]);
    assert.equal(await delivery.resolveGrant(pdfToken, buyer), undefined);
  }
  assert.equal(await getProduct(db.pool, 'night-drive'), undefined);
  assert.equal((await delivery.details(priorId!, buyer))?.license.status, 'ready');
});

test('admin publication validates slots and deleting a purchased product preserves paid delivery', async () => {
  const address = server.address();
  assert(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;
  const jsonHeaders = { 'Content-Type': 'application/json', 'X-Beatstore-Request': '1' };
  async function cookieFor(loginEmail: string) {
    const login = await fetch(url + '/api/account/login', {
      method: 'POST', headers: jsonHeaders, body: JSON.stringify({ email: loginEmail, password }),
    });
    assert.equal(login.status, 200);
    return login.headers.get('set-cookie')!.split(';')[0]!;
  }
  const buyerCookie = await cookieFor(email);
  assert.equal((await fetch(url + '/api/admin/products', { headers: { cookie: buyerCookie } })).status, 403);
  const cookie = await cookieFor(adminEmail);
  const api = (suffix: string, method: string, body: object) => fetch(url + '/api/admin/products' + suffix, {
    method, headers: { ...jsonHeaders, cookie }, body: JSON.stringify(body),
  });
  const created = await api('', 'POST', { slug: 'test-kit', type: 'drumkit', title: 'Набор для проверки', description: 'Учебный набор' });
  assert.equal(created.status, 201);
  const { id } = await created.json();
  assert.equal((await api(`/${id}/publication`, 'POST', { publish: true })).status, 409);
  assert.equal((await api(`/${id}/prices/drumkit`, 'POST', { price: '1200.00' })).status, 204);
  const assets = await db.pool.query<{ purpose: string; storage_key: string }>(`
    SELECT f.purpose,f.storage_key FROM product_files f JOIN products p ON p.id=f.product_id WHERE p.slug='neon-drums'`);
  const { readFile } = await import('node:fs/promises');
  const upload = (slot: string, body: Buffer<ArrayBufferLike>) => fetch(url + `/api/admin/products/${id}/files/${slot}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', 'X-Beatstore-Request': '1', cookie }, body: Uint8Array.from(body),
  });
  assert.equal((await upload('cover', Buffer.from('invalid'))).status, 400);
  for (const asset of assets.rows) {
    const result = await upload(asset.purpose === 'primary' ? 'drumkit' : asset.purpose, await readFile(path.join(storage, asset.storage_key)));
    assert.equal(result.status, 204);
  }
  assert.equal((await api(`/${id}/publication`, 'POST', { publish: true })).status, 204);
  assert(await getProduct(db.pool, 'test-kit'));
  assert.equal((await api(`/${id}`, 'DELETE', {})).status, 200);
  assert.equal(await getProduct(db.pool, 'test-kit'), undefined);

  const paid = (await buyerOrders(db.pool, buyer)).find(order => order.productTitle === 'Neon Drums' && order.status === 'paid')!;
  const purchased = await getProduct(db.pool, 'neon-drums');
  assert(purchased);
  const delivery = new Fulfillment(db.pool, storage);
  const old = await delivery.details(paid.id, buyer);
  assert(old);
  const delayed = await placeOrder(db.pool, other, await selection('neon-drums', 'drumkit'));
  const sourceFile = assets.rows.find(asset => asset.purpose === 'primary')!;
  const replaced = await fetch(url + `/api/admin/products/${purchased.id}/files/drumkit`, {
    method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', 'X-Beatstore-Request': '1', cookie },
    body: Uint8Array.from(await readFile(path.join(storage, sourceFile.storage_key))),
  });
  assert.equal(replaced.status, 204);
  const currentFile = await db.pool.query('SELECT file_id FROM variant_files WHERE product_id=$1', [purchased.id]);
  assert.notEqual(currentFile.rows[0].file_id, old.files[0]?.id);
  assert.equal((await api(`/${purchased.id}/prices/drumkit`, 'POST', { price: '800.00' })).status, 204);
  assert.equal((await getProduct(db.pool, 'neon-drums'))?.variants[0]?.price, '800.00');
  const removed = await api(`/${purchased.id}`, 'DELETE', {});
  assert.equal((await removed.json()).result, 'archived');
  assert.equal(await getProduct(db.pool, 'neon-drums'), undefined);
  assert.deepEqual(await delivery.details(paid.id, buyer), old);
  const pendingProvider: Payment = { id: randomUUID(), orderId: delayed.id, amount: delayed.price, currency: 'RUB', paid: true, status: 'succeeded' };
  const checkout = new Checkout(db.pool, {
    create: async () => pendingProvider, get: async () => pendingProvider, cancel: async () => pendingProvider,
  }, new URL(url));
  assert.equal((await checkout.begin(delayed.id, other)).status, 'paid');
  assert.equal((await delivery.details(delayed.id, other))?.files[0]?.id, old.files[0]?.id);
  const grant = await fetch(url + `/api/fulfillment/orders/${paid.id}/grants`, {
    method: 'POST', headers: { ...jsonHeaders, cookie: buyerCookie }, body: JSON.stringify({ fileId: null }),
  });
  assert.equal(grant.status, 200);
  const download = (await grant.json()).url as string;
  assert.equal((await fetch(url + download)).status, 401);
  const pdf = await fetch(url + download, { headers: { cookie: buyerCookie } });
  assert.equal(pdf.status, 200);
  assert.equal(Buffer.from(await pdf.arrayBuffer()).toString('ascii', 0, 5), '%PDF-');

  // A separate demo row without any order can be deleted permanently.
  const removableSlug = 'glacier';
  const { rows } = await db.pool.query('SELECT id FROM products WHERE slug=$1', [removableSlug]);
  const glacier = rows[0].id;
  await db.pool.query('DELETE FROM order_files WHERE product_id=$1', [glacier]);
  await db.pool.query('DELETE FROM orders WHERE product_id=$1', [glacier]);
  assert.equal((await (await api('/' + glacier, 'DELETE', {})).json()).result, 'deleted');
  await seedCatalog(db.pool, storage);
  assert.equal(await getProduct(db.pool, removableSlug), undefined);
});

test('backup restores purchases, immutable files and generated licenses into independent storage', async () => {
  const copy = path.join(storage, 'backup');
  const backup = await createBackup(db.pool, storage, copy);
  assert(backup.orders >= 5 && backup.licenses >= 5);
  const recovered = await isolatedDatabase();
  try {
    const restoredStorage = path.join(storage, 'recovered');
    assert.deepEqual(await restoreBackup(recovered.pool, copy, restoredStorage), backup);
    const paid = (await buyerOrders(db.pool, buyer)).find(order => order.status === 'paid')!;
    const delivery = new Fulfillment(recovered.pool, restoredStorage);
    const original = new Fulfillment(db.pool, storage);
    assert.deepEqual(await delivery.details(paid.id, buyer), await original.details(paid.id, buyer));
    const grant = await delivery.grant(paid.id, buyer, null);
    assert(grant);
    const file = await delivery.resolveGrant(grant, buyer);
    assert(file);
    const { readFile } = await import('node:fs/promises');
    const pdf = await readFile(path.join(restoredStorage, file.key));
    assert.equal(pdf.toString('ascii', 0, 5), '%PDF-');
    assert.equal((await recovered.pool.query('SELECT count(*)::int AS count FROM account_sessions')).rows[0].count, 0);
  } finally { await recovered.close(); }
});
