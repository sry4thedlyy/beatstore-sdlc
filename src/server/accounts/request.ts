import type express from 'express';
import type { AccountStore } from './store.js';

export function sessionToken(req: express.Request) {
  const match = /(?:^|;\s*)beatstore_session=([a-f0-9]{64})(?:;|$)/.exec(req.get('cookie') || '');
  return match?.[1];
}

export async function requestAccount(accounts: AccountStore, req: express.Request) {
  const token = sessionToken(req);
  return token ? accounts.session(token) : undefined;
}

export const sameOriginRequest: express.RequestHandler = (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (req.method === 'GET' || req.method === 'HEAD') {
    next();
    return;
  }
  // A cross-origin browser request cannot attach this header without CORS approval.
  const site = req.get('sec-fetch-site');
  if (req.get('x-beatstore-request') !== '1' || (site && site !== 'same-origin')) {
    res.status(403).json({ error: 'Запрос отклонён. Откройте Beatstore и повторите действие.' });
    return;
  }
  next();
};

export const sameOriginJson: express.RequestHandler = (req, res, next) => {
  sameOriginRequest(req, res, () => {
    if (req.method !== 'GET' && req.method !== 'HEAD' && !req.is('application/json')) {
      res.status(415).json({ error: 'Ожидается запрос в формате JSON.' });
      return;
    }
    next();
  });
};
