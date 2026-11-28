import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { after, before, test } from 'node:test';
import { createApp } from '../src/server/app.js';
import { hashPassword } from '../src/server/accounts/credentials.js';
import { AccountStore, tokenHash } from '../src/server/accounts/store.js';
import { isolatedDatabase } from './helpers/database.js';

let db: Awaited<ReturnType<typeof isolatedDatabase>>;
let server: Server;
let url: string;
const password = 'учебный пароль для входа';
const replacement = 'новый учебный пароль для входа';
const headers = { 'Content-Type': 'application/json', 'X-Beatstore-Request': '1' };

before(async () => {
  db = await isolatedDatabase();
  server = createApp(db.pool).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  url = `http://127.0.0.1:${address.port}/api/account`;
});

after(async () => {
  if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  if (db) await db.close();
});

function post(route: string, body: object, cookie = '') {
  return fetch(url + route, { method: 'POST', headers: { ...headers, cookie }, body: JSON.stringify(body) });
}

async function login(email: string, value = password) {
  const response = await post('/login', { email, password: value });
  assert.equal(response.status, 200);
  const fullCookie = response.headers.get('set-cookie');
  assert(fullCookie && fullCookie.includes('HttpOnly') && fullCookie.includes('SameSite=Lax'));
  const cookie = fullCookie.split(';')[0]!;
  const body = await response.json();
  assert(!('password_hash' in body.account));
  return cookie;
}

async function session(cookie: string) {
  const response = await fetch(url + '/session', { headers: { cookie } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return (await response.json()).account;
}

test('concurrent attempts register one normalized buyer regardless of supplied role', async () => {
  const credentials = { name: '  Покупатель  ', password, role: 'admin' };
  const results = await Promise.all([
    post('/register', { ...credentials, email: ' Student@Example.test ' }),
    post('/register', { ...credentials, email: 'student@example.TEST' }),
  ]);
  assert.deepEqual(results.map(result => result.status).sort(), [201, 409]);
  const rows = await db.pool.query('SELECT * FROM accounts WHERE email=$1', ['student@example.test']);
  assert.equal(rows.rowCount, 1);
  assert.equal(rows.rows[0].role, 'buyer');
  assert.equal(rows.rows[0].name, 'Покупатель');
  assert.match(rows.rows[0].password_hash, /^scrypt-v1:/);
  assert(!rows.rows[0].password_hash.includes(password));
  assert.equal((await post('/register', { name: 'A', email: 'bad-email', password })).status, 400);
});

test('session is checked by the server, expires, and is revoked on logout', async () => {
  assert.equal(await session(''), null);
  assert.equal((await post('/login', { email: 'student@example.test', password: 'wrong' })).status, 401);
  const cookie = await login(' STUDENT@EXAMPLE.TEST ');
  assert.equal((await session(cookie)).email, 'student@example.test');
  assert.equal((await post('/logout', {}, cookie)).status, 204);
  assert.equal(await session(cookie), null);

  const expired = await login('student@example.test');
  const token = expired.split('=')[1]!;
  const stored = await db.pool.query('SELECT token_hash FROM account_sessions WHERE token_hash=$1', [tokenHash(token)]);
  assert.equal(stored.rowCount, 1);
  assert.notEqual(stored.rows[0].token_hash, token);
  await db.pool.query("UPDATE account_sessions SET expires_at=now()-interval '1 minute' WHERE token_hash=$1", [tokenHash(token)]);
  assert.equal(await session(expired), null);
});

test('password change requires the current password, rotates the session and revokes other sessions', async () => {
  const email = 'student@example.test';
  const first = await login(email);
  const second = await login(email);
  const payload = { currentPassword: password, newPassword: replacement };
  assert.equal((await post('/password', payload)).status, 401);
  assert.equal((await post('/password', { ...payload, currentPassword: 'wrong' }, first)).status, 400);
  assert.equal((await session(first)).email, email);
  const response = await post('/password', payload, first);
  assert.equal(response.status, 204);
  const rotated = response.headers.get('set-cookie')!.split(';')[0]!;
  assert.notEqual(rotated, first);
  assert.equal((await session(rotated)).email, email);
  assert.equal(await session(first), null);
  assert.equal(await session(second), null);
  assert.equal((await post('/login', { email, password })).status, 401);
  await login(email, replacement);
});

test('an administrator can be provisioned privately without overwriting existing accounts', async () => {
  const store = new AccountStore(db.pool);
  const hash = await hashPassword(password);
  assert.equal(await store.create('Administrator', 'student@example.test', hash, 'admin'), undefined);
  await store.create('Administrator', 'admin@example.test', hash, 'admin');
  const cookie = await login('admin@example.test');
  assert.equal((await session(cookie)).role, 'admin');
});

test('state-changing routes reject requests without the same-origin request contract', async () => {
  const cookie = await login('admin@example.test');
  const simple = await fetch(url + '/logout', { method: 'POST', headers: { cookie } });
  assert.equal(simple.status, 403);
  const crossSite = await fetch(url + '/logout', {
    method: 'POST',
    headers: { ...headers, cookie, 'Sec-Fetch-Site': 'cross-site' },
    body: '{}',
  });
  assert.equal(crossSite.status, 403);
  assert.equal((await session(cookie)).email, 'admin@example.test');
});
