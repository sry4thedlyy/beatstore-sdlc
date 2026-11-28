import path from 'node:path';
import { realpath } from 'node:fs/promises';
import express from 'express';
import type pg from 'pg';
import { requestAccount, sameOriginJson } from '../accounts/request.js';
import { AccountStore } from '../accounts/store.js';
import { uuidPattern } from '../orders/routes.js';
import { Fulfillment } from './store.js';

export function fulfillmentRoutes(pool: pg.Pool, storage: string) {
  const router = express.Router();
  const accounts = new AccountStore(pool);
  const fulfillment = new Fulfillment(pool, storage);
  router.use(sameOriginJson, express.json({ limit: '8kb' }));
  router.use(async (req, res, next) => {
    const account = await requestAccount(accounts, req);
    if (!account || account.role !== 'buyer') {
      res.status(401).json({ error: 'Войдите под аккаунтом покупателя.' });
      return;
    }
    res.locals.accountId = account.id;
    next();
  });
  router.get('/orders/:id', async (req, res) => {
    const details = uuidPattern.test(req.params.id) && await fulfillment.details(req.params.id, res.locals.accountId);
    if (!details) res.status(404).json({ error: 'Оплаченный заказ не найден.' });
    else res.json(details);
  });
  router.post('/orders/:id/license', async (req, res) => {
    const id = req.params.id;
    if (!uuidPattern.test(id) || !await fulfillment.details(id, res.locals.accountId)) {
      res.status(404).json({ error: 'Оплаченный заказ не найден.' });
      return;
    }
    res.json({ license: await fulfillment.prepare(id) });
  });
  router.post('/orders/:id/grants', async (req, res) => {
    const fileId: unknown = req.body?.fileId;
    if (!uuidPattern.test(req.params.id) || (fileId !== null && (typeof fileId !== 'string' || !uuidPattern.test(fileId)))) {
      res.status(400).json({ error: 'Файл не указан.' });
      return;
    }
    const token = await fulfillment.grant(req.params.id, res.locals.accountId, fileId);
    if (!token) res.status(404).json({ error: 'Файл недоступен.' });
    else res.json({ url: '/api/fulfillment/download/' + token });
  });
  router.get('/download/:token', async (req, res) => {
    const file = /^[a-f0-9]{64}$/.test(req.params.token) && await fulfillment.resolveGrant(req.params.token, res.locals.accountId);
    if (!file) {
      res.status(404).json({ error: 'Ссылка недействительна.' });
      return;
    }
    const root = await realpath(storage);
    const target = await realpath(path.resolve(root, file.key)).catch(() => null);
    const relative = target && path.relative(root, target);
    if (!relative || !relative.startsWith('private' + path.sep) || path.isAbsolute(relative)) {
      res.status(404).json({ error: 'Файл недоступен.' });
      return;
    }
    res.type(file.mediaType).download(relative, file.name, { root, dotfiles: 'deny', cacheControl: false });
  });
  return router;
}
