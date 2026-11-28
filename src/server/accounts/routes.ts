import express from 'express';
import type pg from 'pg';
import { minPasswordLength } from '../../shared/accounts.js';
import { accountName, emailAddress, hashPassword, newPassword, passwordInput, verifyPassword } from './credentials.js';
import { AccountStore, sessionMaxAge } from './store.js';

const cookieName = 'beatstore_session';
const cookieOptions = (req: express.Request) => ({
  httpOnly: true, sameSite: 'lax' as const, secure: req.secure || process.env.BEATSTORE_SECURE_COOKIES === '1',
  path: '/',
});

function sessionToken(req: express.Request) {
  const match = /(?:^|;\s*)beatstore_session=([a-f0-9]{64})(?:;|$)/.exec(req.get('cookie') || '');
  return match?.[1];
}

type AccountAction = (req: express.Request, res: express.Response) => Promise<void>;

function limitAttempts() {
  const windowMs = 5 * 60_000;
  const attempts = new Map<string, { count: number; until: number }>();
  let sweepingAt = 0;
  let running = 0;
  return (action: AccountAction): AccountAction => async (req, res) => {
    const key = req.ip ?? 'local';
    const now = Date.now();
    if (now >= sweepingAt) {
      for (const [ip, entry] of attempts) if (entry.until <= now) attempts.delete(ip);
      sweepingAt = now + 60_000;
    }
    const previous = attempts.get(key);
    const entry = previous && previous.until > now ? previous : { count: 0, until: now + windowMs };
    if (entry.count >= 30 || running >= 4 || (!previous && attempts.size >= 4096)) {
      res.status(429).json({ error: 'Слишком много запросов. Попробуйте позже.' });
      return;
    }
    entry.count++;
    attempts.set(key, entry);
    running++;
    try {
      await action(req, res);
    } finally {
      running--;
    }
  };
}

export function accountRoutes(pool: pg.Pool) {
  const router = express.Router();
  const accounts = new AccountStore(pool);
  const limited = limitAttempts();
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    // Requests from other origins cannot add this header without CORS approval.
    // Reject simple form requests and requests explicitly reported as cross-origin.
    const site = req.get('sec-fetch-site');
    if (req.method === 'POST' && (req.get('x-beatstore-request') !== '1' || (site && site !== 'same-origin'))) {
      res.status(403).json({ error: 'Запрос отклонён. Откройте Beatstore и повторите действие.' });
      return;
    }
    if (req.method === 'POST' && !req.is('application/json')) {
      res.status(415).json({ error: 'Ожидается запрос в формате JSON.' });
      return;
    }
    next();
  });
  router.use(express.json({ limit: '8kb', strict: true }));

  router.post('/register', limited(async (req, res) => {
    const { name, email, password } = req.body ?? {};
    const cleanName = accountName(name);
    const cleanEmail = emailAddress(email);
    if (!cleanName || !cleanEmail || !newPassword(password)) {
      res.status(400).json({ error: `Укажите имя, корректный email и пароль не короче ${minPasswordLength} символов.` });
      return;
    }
    const account = await accounts.create(cleanName, cleanEmail, await hashPassword(password), 'buyer');
    if (!account) {
      res.status(409).json({ error: 'Аккаунт с таким email уже есть. Войдите в него.' });
      return;
    }
    res.status(201).json({ account });
  }));

  router.post('/login', limited(async (req, res) => {
    const { email, password } = req.body ?? {};
    const cleanEmail = emailAddress(email);
    if (!cleanEmail || !passwordInput(password)) {
      res.status(400).json({ error: 'Укажите корректный email и пароль.' });
      return;
    }
    const account = await accounts.credentials(cleanEmail);
    const correct = await verifyPassword(password, account?.password_hash);
    const session = correct && account ? await accounts.signIn(account) : undefined;
    if (!session) {
      res.status(401).json({ error: 'Неверный email или пароль.' });
      return;
    }
    const previousToken = sessionToken(req);
    if (previousToken) await accounts.signOut(previousToken);
    res.cookie(cookieName, session.token, { ...cookieOptions(req), maxAge: sessionMaxAge }).json({ account: session.account });
  }));

  router.get('/session', async (req, res) => {
    const token = sessionToken(req);
    const account = token ? await accounts.session(token) : undefined;
    res.json({ account: account ?? null });
  });

  router.post('/logout', async (req, res) => {
    const token = sessionToken(req);
    if (token) await accounts.signOut(token);
    res.clearCookie(cookieName, cookieOptions(req)).status(204).end();
  });

  router.post('/password', limited(async (req, res) => {
    const token = sessionToken(req);
    const account = token ? await accounts.session(token) : undefined;
    if (!token || !account) {
      res.status(401).json({ error: 'Войдите, чтобы изменить пароль.' });
      return;
    }
    const { currentPassword, newPassword: nextPassword } = req.body ?? {};
    if (!passwordInput(currentPassword) || !newPassword(nextPassword) || currentPassword === nextPassword) {
      res.status(400).json({ error: `Укажите текущий и новый пароль. Новый пароль должен отличаться и содержать не менее ${minPasswordLength} символов.` });
      return;
    }
    const record = await accounts.credentials(account.email);
    if (!record || !await verifyPassword(currentPassword, record.password_hash)) {
      res.status(400).json({ error: 'Текущий пароль не совпадает.' });
      return;
    }
    const replacement = await accounts.changePassword(account.id, token, record.password_hash, await hashPassword(nextPassword));
    if (!replacement) {
      res.status(401).json({ error: 'Сеанс изменился. Войдите снова.' });
      return;
    }
    res.cookie(cookieName, replacement, { ...cookieOptions(req), maxAge: sessionMaxAge }).status(204).end();
  }));

  const jsonErrors: express.ErrorRequestHandler = (error, _req, res, next) => {
    if (error.type === 'entity.too.large') {
      res.status(413).json({ error: 'Данные формы слишком длинные.' });
    } else if (error.type === 'entity.parse.failed') {
      res.status(400).json({ error: 'Не удалось прочитать данные формы.' });
    } else {
      next(error);
    }
  };
  router.use(jsonErrors);
  return router;
}
