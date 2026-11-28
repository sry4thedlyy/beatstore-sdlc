import { openDatabase } from '../src/server/infrastructure/database.js';
import { accountName, emailAddress, hashPassword, newPassword } from '../src/server/accounts/credentials.js';
import { AccountStore } from '../src/server/accounts/store.js';
import { minPasswordLength } from '../src/shared/accounts.js';

const name = accountName(process.env.BEATSTORE_ADMIN_NAME);
const email = emailAddress(process.env.BEATSTORE_ADMIN_EMAIL);
const password = process.env.BEATSTORE_ADMIN_PASSWORD;
if (!name || !email || !newPassword(password)) {
  throw new Error(`Задайте BEATSTORE_ADMIN_NAME, BEATSTORE_ADMIN_EMAIL и BEATSTORE_ADMIN_PASSWORD (не менее ${minPasswordLength} символов).`);
}
const db = await openDatabase();
try {
  const account = await new AccountStore(db.pool).create(name, email, await hashPassword(password), 'admin');
  if (!account) throw new Error('Аккаунт с этим email уже существует. Роль существующего аккаунта не изменена.');
  console.log('Аккаунт администратора создан.');
} finally {
  await db.close();
}
