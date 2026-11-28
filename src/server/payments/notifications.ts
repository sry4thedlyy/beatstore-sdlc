import { timingSafeEqual } from 'node:crypto';
import express from 'express';
import { CheckoutError, type Checkout } from './checkout.js';
import { providerIdPattern } from './yookassa.js';

export function notifications(checkout: Checkout, token?: string) {
  const router = express.Router();
  router.post('/:token', (req, res, next) => {
    const received = Buffer.from(req.params.token);
    const expected = Buffer.from(token ?? '');
    if (expected.length < 32 || received.length !== expected.length || !timingSafeEqual(received, expected)) {
      res.sendStatus(404);
      return;
    }
    next();
  }, express.json({ limit: '16kb' }), async (req, res) => {
    const id: unknown = req.body?.object?.id;
    if (typeof id !== 'string' || !providerIdPattern.test(id)) {
      res.sendStatus(400);
      return;
    }
    try {
      await checkout.acceptNotification(id);
      res.sendStatus(200);
    } catch (error) {
      if (!(error instanceof CheckoutError)) throw error;
      res.sendStatus(error.status === 404 ? 200 : error.status);
    }
  });
  return router;
}
