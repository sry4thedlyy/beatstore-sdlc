import express from 'express';
import type pg from 'pg';
import type { VariantKind } from '../../shared/catalog.js';
import { AccountStore } from '../accounts/store.js';
import { requestAccount, sameOriginRequest } from '../accounts/request.js';
import { uuidPattern } from '../orders/routes.js';
import { AdminCatalog, CatalogError } from './catalog.js';

const variantKinds = ['mp3', 'wav', 'trackout', 'exclusive', 'drumkit'];
const maxBytes = Number(process.env.BEATSTORE_UPLOAD_LIMIT_MB || '32') * 1024 * 1024;
if (!Number.isSafeInteger(maxBytes) || maxBytes < 1024 * 1024 || maxBytes > 64 * 1024 * 1024) {
  throw new Error('BEATSTORE_UPLOAD_LIMIT_MB должен задавать размер от 1 до 64 МБ.');
}

export function adminRoutes(pool: pg.Pool, storage: string) {
  const admin = new AdminCatalog(pool, storage);
  const accounts = new AccountStore(pool);
  const router = express.Router();
  router.use(sameOriginRequest, async (req, res, next) => {
    const account = await requestAccount(accounts, req);
    if (account?.role !== 'admin') {
      res.status(account ? 403 : 401).json({ error: 'Раздел доступен администратору.' });
      return;
    }
    next();
  }, express.json({ limit: '16kb' }));
  router.param('id', (_req, _res, next, id: string) => {
    next(uuidPattern.test(id) ? undefined : new CatalogError('Товар не найден.', 404));
  });

  router.get('/products', async (_req, res) => { res.json({ products: await admin.list(), maxBytes }); });
  router.post('/products', async (req, res) => {
    const { type, slug } = req.body ?? {};
    if ((type !== 'beat' && type !== 'drumkit') || typeof slug !== 'string' || slug.length > 120 ||
        !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug)) throw new CatalogError('Укажите тип и адрес карточки латиницей.');
    res.status(201).json({ id: await admin.create(type, slug, req.body) });
  });
  router.patch('/products/:id', async (req, res) => {
    await admin.edit(req.params.id, req.body ?? {});
    res.sendStatus(204);
  });
  router.post('/products/:id/prices/:kind', async (req, res) => {
    const { id, kind } = req.params;
    const amount: unknown = req.body?.price;
    if (!variantKinds.includes(kind) || typeof amount !== 'string' || !/^\d{1,10}\.\d{2}$/.test(amount) || Number(amount) <= 0) {
      throw new CatalogError('Введите цену в рублях с двумя знаками после запятой.');
    }
    await admin.price(id, kind as VariantKind, amount);
    res.sendStatus(204);
  });
  const upload = express.raw({ type: 'application/octet-stream', limit: maxBytes });
  let uploads = 0;
  router.put('/products/:id/files/:slot', (req, res, next) => {
    if (!req.is('application/octet-stream')) { next(new CatalogError('Выберите файл.')); return; }
    if (uploads >= 2) { next(new CatalogError('Дождитесь окончания другой загрузки.', 429)); return; }
    uploads++;
    res.once('close', () => { uploads--; });
    next();
  }, upload, async (req, res) => {
    const { id, slot } = req.params;
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new CatalogError('Файл пуст.');
    if (slot !== 'cover' && slot !== 'demo' && !variantKinds.includes(slot)) throw new CatalogError('Неизвестное поле файла.');
    await admin.upload(id, slot as VariantKind | 'cover' | 'demo', req.body);
    res.sendStatus(204);
  });
  router.post('/products/:id/publication', async (req, res) => {
    if (typeof req.body?.publish !== 'boolean') throw new CatalogError('Выберите действие с публикацией.');
    await admin.publish(req.params.id, req.body.publish);
    res.sendStatus(204);
  });
  router.delete('/products/:id', async (req, res) => {
    res.json({ result: await admin.remove(req.params.id) });
  });
  const errors: express.ErrorRequestHandler = (error, _req, res, next) => {
    if (error instanceof CatalogError) res.status(error.status).json({ error: error.message });
    else if (error.type === 'entity.too.large') res.status(413).json({ error: 'Файл или данные превышают допустимый размер.' });
    else if (error.type === 'entity.parse.failed') res.status(400).json({ error: 'Некорректные данные формы.' });
    else next(error);
  };
  router.use(errors);
  return router;
}
