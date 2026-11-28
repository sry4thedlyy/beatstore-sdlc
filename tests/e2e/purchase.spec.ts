import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { test, expect } from '@playwright/test';
import { isolatedDatabase } from '../helpers/database.js';
import { config } from '../../src/server/config.js';
import { createApp } from '../../src/server/app.js';
import { seedCatalog } from '../../src/server/demo/seed.js';
import { Checkout } from '../../src/server/payments/checkout.js';
import type { Payment } from '../../src/server/payments/yookassa.js';
import { Fulfillment } from '../../src/server/fulfillment/store.js';

test('buyer chooses a WAV, confirms test payment, and downloads the WAV and license', async ({ page }) => {
  test.setTimeout(60_000);
  const db = await isolatedDatabase();
  await mkdir(config.dataDir, { recursive: true });
  const storage = await mkdtemp(path.join(config.dataDir, 'browser-purchase-'));
  const paymentById = new Map<string, Payment>();
  const checkout = new Checkout(db.pool, {
    async create(order) {
      const id = randomUUID();
      const record: Payment = {
        id, orderId: order.id, amount: order.price, currency: 'RUB', status: 'pending', paid: false,
        confirmationUrl: '/__test-confirm/' + id,
      };
      paymentById.set(id, record);
      return record;
    },
    async get(id) { return paymentById.get(id)!; },
    async cancel(id) { return { ...paymentById.get(id)!, status: 'canceled' }; },
  }, new URL('http://127.0.0.1'));
  const app = createApp(db.pool, storage, checkout);
  app.get('/__test-confirm/:id', (req, res) => {
    if (!paymentById.has(req.params.id)) { res.sendStatus(404); return; }
    res.send('<form method="post"><button>Подтвердить тестовый платёж</button></form>');
  });
  app.post('/__test-confirm/:id', (req, res) => {
    const payment = paymentById.get(req.params.id);
    if (!payment) { res.sendStatus(404); return; }
    payment.status = 'succeeded';
    payment.paid = true;
    res.redirect('/profile?order=' + payment.orderId);
  });
  const delivery = new Fulfillment(db.pool, storage);
  let inFlight: Promise<void> | undefined;
  let server: ReturnType<typeof app.listen> | undefined;
  let worker: ReturnType<typeof setInterval> | undefined;
  try {
    await seedCatalog(db.pool, storage);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert(address && typeof address !== 'string');
    worker = setInterval(() => {
      if (!inFlight) inFlight = delivery.preparePending().finally(() => { inFlight = undefined; });
    }, 750);
    const base = `http://127.0.0.1:${address.port}`;
    const email = 'buyer@example.test';
    const password = 'Beatstore checkout test password';
    await page.goto(base + '/register');
    await page.getByLabel('Имя для лицензии').fill('Учебный Покупатель');
    await page.getByLabel('Email').fill(email);
    await page.getByLabel('Пароль', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Создать аккаунт' }).click();
    await expect(page.getByRole('status')).toContainText('Аккаунт создан');
    await page.getByLabel('Email').fill(email);
    await page.getByLabel('Пароль', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Войти' }).click();
    await expect(page).toHaveURL(/\/profile$/);
    await page.goto(base + '/products/night-drive');
    const wav = page.locator('.variant').filter({ hasText: 'WAV лизинг' });
    await wav.locator('summary').click();
    await wav.getByRole('button', { name: 'Перейти к тестовой оплате' }).click();
    await page.getByRole('button', { name: 'Подтвердить тестовый платёж' }).click();
    await expect(page.getByText('Ожидает оплаты')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Скачать PDF-лицензию' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Проверить статус' }).click();
    await expect(page.getByText('Оплачен', { exact: true })).toBeVisible();
    const downloadWav = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Скачать night-drive.wav', exact: true }).click();
    const wavFile = await downloadWav;
    expect(wavFile.suggestedFilename()).toBe('night-drive.wav');
    expect((await readFile(await wavFile.path())).toString('ascii', 0, 4)).toBe('RIFF');
    const downloadPdf = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Скачать PDF-лицензию' }).click();
    const pdfFile = await downloadPdf;
    expect(pdfFile.suggestedFilename()).toMatch(/^BS-.*\.pdf$/);
    expect((await readFile(await pdfFile.path())).toString('ascii', 0, 5)).toBe('%PDF-');
  } finally {
    if (worker) clearInterval(worker);
    await inFlight;
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    await db.close();
    assert.equal(path.dirname(storage), config.dataDir);
    await rm(storage, { recursive: true, force: true });
  }
});
