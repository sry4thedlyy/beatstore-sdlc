import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';

test('a visitor registers, signs in, changes their password and signs out', async ({ page }) => {
  const email = `browser-${randomUUID()}@example.test`;
  const password = 'Beatstore test password 1';
  const replacement = 'Beatstore test password 2';
  await page.goto('/');
  await page.getByRole('link', { name: 'Вход', exact: true }).click();
  await page.getByRole('link', { name: 'Зарегистрироваться' }).click();
  await page.getByLabel('Имя для лицензии').fill('Покупатель Beatstore');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Пароль', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Создать аккаунт' }).click();
  await expect(page.getByRole('status')).toContainText('Аккаунт создан');

  const signIn = async (value: string) => {
    await page.getByLabel('Email').fill(email);
    await page.getByLabel('Пароль', { exact: true }).fill(value);
    await page.getByRole('button', { name: 'Войти' }).click();
  };
  await signIn(password);
  await expect(page.locator('dd').filter({ hasText: email })).toBeVisible();
  await expect(page.getByText('Покупатель Beatstore', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByLabel('Текущий пароль').fill(password);
  await page.getByLabel('Новый пароль').fill(replacement);
  await page.getByRole('button', { name: 'Сохранить пароль' }).click();
  await expect(page.getByRole('status')).toContainText('Пароль изменён');
  await page.reload();
  await expect(page.getByText(email, { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Выйти' }).click();
  await expect(page).toHaveURL(/\/login$/);

  await page.goto('/profile');
  await expect(page.getByText('Войдите, чтобы открыть профиль.')).toBeVisible();
  await page.getByRole('main').getByRole('link', { name: 'Войти', exact: true }).click();
  await signIn(password);
  await expect(page.getByRole('alert')).toHaveText('Неверный email или пароль.');
  await signIn(replacement);
  await expect(page.getByText(email, { exact: true })).toBeVisible();
});
