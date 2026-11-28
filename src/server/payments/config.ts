import type pg from 'pg';
import { config } from '../config.js';
import { Checkout } from './checkout.js';
import { YooKassa } from './yookassa.js';

export function configuredCheckout(pool: pg.Pool) {
  const shop = process.env.YOOKASSA_TEST_SHOP_ID;
  const secret = process.env.YOOKASSA_TEST_SECRET_KEY;
  const origin = new URL(process.env.BEATSTORE_PUBLIC_ORIGIN || `http://127.0.0.1:${config.port}`);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
  if (origin.username || origin.password || (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && loopback))) {
    throw new Error('BEATSTORE_PUBLIC_ORIGIN должен содержать HTTPS-адрес или локальный HTTP-адрес.');
  }
  return new Checkout(pool, shop && secret ? new YooKassa(shop, secret) : undefined, origin);
}
