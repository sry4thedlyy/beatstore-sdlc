import express from 'express';
import type pg from 'pg';
import type { VariantKind } from '../../shared/catalog.js';
import { AccountStore } from '../accounts/store.js';
import { requestAccount, sameOriginJson } from '../accounts/request.js';
import { buyerOrders, OrderConflict, placeOrder, type OrderSelection } from './store.js';
import { CheckoutError, type Checkout } from '../payments/checkout.js';
import { Fulfillment } from '../fulfillment/store.js';

export const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const kinds = new Set<string>(['mp3', 'wav', 'trackout', 'exclusive', 'drumkit']);

function orderSelection(input: unknown): OrderSelection | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const { productId, requestKey, kind, price, termsVersion, templateVersion } = input as Record<string, unknown>;
  if (typeof productId !== 'string' || !uuidPattern.test(productId) ||
      typeof requestKey !== 'string' || !uuidPattern.test(requestKey) ||
      typeof kind !== 'string' || !kinds.has(kind) ||
      typeof price !== 'string' || !/^\d{1,10}\.\d{2}$/.test(price) ||
      typeof termsVersion !== 'string' || !termsVersion || termsVersion.length > 80 ||
      typeof templateVersion !== 'string' || !templateVersion || templateVersion.length > 80) return undefined;
  return { productId, requestKey, kind: kind as VariantKind, price, termsVersion, templateVersion };
}

export function orderRoutes(pool: pg.Pool, checkout: Checkout, storageRoot: string) {
  const router = express.Router();
  const accounts = new AccountStore(pool);
  router.use(sameOriginJson, express.json({ limit: '8kb' }));
  const fulfillment = new Fulfillment(pool, storageRoot);
  router.use(async (req, res, next) => {
    const account = await requestAccount(accounts, req);
    if (!account) {
      res.status(401).json({ error: 'Войдите, чтобы открыть заказы.' });
      return;
    }
    if (account.role !== 'buyer') {
      res.status(403).json({ error: 'Заказы доступны аккаунту покупателя.' });
      return;
    }
    res.locals.accountId = account.id;
    next();
  });
  router.get('/', async (_req, res) => {
    res.json({ orders: await buyerOrders(pool, res.locals.accountId) });
  });
  router.post('/', async (req, res) => {
    const selection = orderSelection(req.body);
    if (!selection) {
      res.status(400).json({ error: 'Проверьте данные выбранного варианта.' });
      return;
    }
    try {
      res.status(201).json({ order: await placeOrder(pool, res.locals.accountId, selection) });
    } catch (error) {
      if (!(error instanceof OrderConflict)) throw error;
      res.status(409).json({ error: error.message });
    }
  });
  router.get('/:id/payment', async (req, res, next) => {
    if (!uuidPattern.test(req.params.id)) { next(); return; }
    res.json(await checkout.details(req.params.id, res.locals.accountId));
  });
  router.post('/:id/:action', async (req, res, next) => {
    const { id, action } = req.params;
    if (!uuidPattern.test(id) || !['payment', 'refresh', 'simulate'].includes(action)) {
      next();
      return;
    }
    const account = res.locals.accountId;
    if (action === 'simulate') {
      const choice: unknown = req.body?.choice;
      if (choice !== 'succeeded' && choice !== 'declined' && choice !== 'canceled') {
        res.status(400).json({ error: 'Выберите результат учебного платежа.' });
        return;
      }
      const payment = await checkout.simulate(id, account, choice);
      if (payment.status === 'paid') await fulfillment.prepare(id);
      res.json(payment);
      return;
    }
    const payment = action === 'payment' ? await checkout.begin(id, account) : await checkout.refresh(id, account);
    if (payment.status === 'paid') await fulfillment.prepare(id);
    res.json(payment);
  });
  const invalidBody: express.ErrorRequestHandler = (error, _req, res, next) => {
    if (error instanceof CheckoutError) {
      res.status(error.status).json({ error: error.message });
    } else if (error.type === 'entity.parse.failed' || error.type === 'entity.too.large') {
      res.status(error.status).json({ error: 'Некорректные данные формы заказа.' });
      return;
    }
    next(error);
  };
  router.use(invalidBody);
  return router;
}
