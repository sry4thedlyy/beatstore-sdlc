import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { maxPasswordLength, minPasswordLength } from '../../shared/accounts.js';

// scrypt-v1 fixes the cost parameters and enables future upgrades to use a new version.
const options = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const dummyHash = 'scrypt-v1:' + '0'.repeat(32) + ':' + '0'.repeat(128);

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, options, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  const key = await derive(password, salt);
  return `scrypt-v1:${salt.toString('hex')}:${key.toString('hex')}`;
}

export async function verifyPassword(password: string, hash = dummyHash) {
  const match = /^scrypt-v1:([a-f0-9]{32}):([a-f0-9]{128})$/.exec(hash);
  if (!match) return false;
  const actual = await derive(password, Buffer.from(match[1]!, 'hex'));
  return timingSafeEqual(actual, Buffer.from(match[2]!, 'hex'));
}

export function emailAddress(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const email = value.trim();
  const [local, domain, extra] = email.split('@');
  if (email.length > 254 || !local || local.length > 64 || !domain || extra !== undefined) return undefined;
  if (!/^[A-Z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Z0-9!#$%&'*+/=?^_`{|}~-]+)*$/i.test(local)) return undefined;
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(domain)) return undefined;
  return email.toLowerCase();
}

export function accountName(value: unknown): string | undefined {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)) return undefined;
  const name = value.trim();
  return name.length >= 1 && name.length <= 100 ? name : undefined;
}

export function passwordInput(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxPasswordLength;
}

export function newPassword(value: unknown): value is string {
  return passwordInput(value) && [...value].length >= minPasswordLength;
}
