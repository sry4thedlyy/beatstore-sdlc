import { createApp } from './app.js';
import { config } from './config.js';
import { openDatabase } from './infrastructure/database.js';
import { configuredCheckout } from './payments/config.js';

const db = await openDatabase();
const checkout = configuredCheckout(db.pool);
let reconciling: Promise<unknown> | undefined;
const reconciliation = setInterval(() => {
  if (!reconciling) {
    reconciling = checkout.reconcile()
      .catch(() => console.error('Не удалось выполнить сверку заказов.'))
      .finally(() => { reconciling = undefined; });
  }
}, 60_000);
reconciliation.unref();
const server = createApp(db.pool, undefined, checkout).listen(config.port, config.host, () => {
  console.log(`Beatstore: http://${config.host}:${config.port} (PostgreSQL: ${db.mode})`);
});
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  clearInterval(reconciliation);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await reconciling;
  await db.close();
}
process.once('SIGINT', () => void shutdown());
process.once('SIGTERM', () => void shutdown());
server.once('error', async () => {
  clearInterval(reconciliation);
  console.error('Не удалось запустить HTTP-сервер. Проверьте HOST и PORT.');
  await db.close();
  process.exitCode = 1;
});
