import path from 'node:path';
import { mkdir, rename, writeFile, unlink } from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { VariantKind } from '../../shared/catalog.js';
import { tokenHash } from '../accounts/store.js';
import { variantLabels } from '../catalog/model.js';
import { renderLicense, type LicenseText } from './pdf.js';

type LicenseRow = { number: string; status: 'preparing' | 'ready' | 'error' };

export class Fulfillment {
  constructor(
    private readonly pool: pg.Pool,
    private readonly storage: string,
    private readonly render = renderLicense,
  ) {}

  async prepare(orderId: string) {
    // Reserve the number outside the generation transaction so a failed render retains it.
    await this.pool.query(`
      INSERT INTO licenses (order_id, number, status)
      SELECT id, 'BS-' || upper(id::text), 'preparing' FROM orders WHERE id=$1 AND status='paid'
      ON CONFLICT DO NOTHING`, [orderId]);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query<LicenseRow & { buyer: string; product: string; kind: VariantKind; title: string; terms: string; paidAt: Date }>(`
        SELECT l.number,l.status,o.buyer_name AS buyer,o.product_title AS product,o.kind,
          o.template_title AS title,o.terms,o.paid_at AS "paidAt"
        FROM licenses l JOIN orders o ON o.id=l.order_id
        WHERE o.id=$1 AND o.status='paid' FOR UPDATE OF l`, [orderId]);
      const license = rows[0];
      if (!license || license.status === 'ready') {
        await client.query('COMMIT');
        return license && { number: license.number, status: license.status };
      }
      const key = `private/licenses/${orderId}.pdf`;
      const target = path.resolve(this.storage, key);
      const temp = target + '.' + randomUUID();
      const text: LicenseText = { ...license, orderId, kind: variantLabels[license.kind] };
      try {
        const bytes = await this.render(text);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(temp, bytes, { flag: 'wx' });
        await rename(temp, target);
      } catch {
        await unlink(temp).catch(() => undefined);
        await client.query("UPDATE licenses SET status='error' WHERE order_id=$1", [orderId]);
        await client.query('COMMIT');
        console.error('Не удалось сформировать учебную лицензию.');
        return { number: license.number, status: 'error' as const };
      }
      await client.query("UPDATE licenses SET status='ready',storage_key=$1,issued_at=now() WHERE order_id=$2", [key, orderId]);
      await client.query('COMMIT');
      return { number: license.number, status: 'ready' as const };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async preparePending() {
    const { rows } = await this.pool.query<{ id: string }>(`
      SELECT o.id FROM orders o LEFT JOIN licenses l ON l.order_id=o.id
      WHERE o.status='paid' AND (l.status IS NULL OR l.status='preparing')
      ORDER BY o.paid_at LIMIT 20`);
    for (const { id } of rows) await this.prepare(id);
  }

  async details(orderId: string, buyerId: string) {
    const result = await this.pool.query<{ number: string | null; status: LicenseRow['status'] | null }>(`
      SELECT l.number,l.status FROM orders o LEFT JOIN licenses l ON l.order_id=o.id
      WHERE o.id=$1 AND o.account_id=$2 AND o.status='paid'`, [orderId, buyerId]);
    const row = result.rows[0];
    if (!row) return undefined;
    const files = await this.pool.query<{ id: string; name: string }>(`
      SELECT f.id,f.original_name AS name FROM order_files ofl
      JOIN product_files f ON f.id=ofl.file_id WHERE ofl.order_id=$1 ORDER BY f.original_name`, [orderId]);
    return { license: { number: row.number, status: row.status ?? 'preparing' }, files: files.rows };
  }

  async grant(orderId: string, buyerId: string, fileId: string | null) {
    const token = randomBytes(32).toString('hex');
    await this.pool.query('DELETE FROM download_grants WHERE expires_at <= now()');
    const result = await this.pool.query(`
      INSERT INTO download_grants (token_hash,order_id,file_id,expires_at)
      SELECT $1,o.id,$4::uuid,now()+interval '10 minutes' FROM orders o
      WHERE o.id=$2 AND o.account_id=$3 AND o.status='paid'
        AND (($4::uuid IS NULL AND EXISTS (
          SELECT 1 FROM licenses l WHERE l.order_id=o.id AND l.status='ready'
        )) OR EXISTS (SELECT 1 FROM order_files f WHERE f.order_id=o.id AND f.file_id=$4))`,
    [tokenHash(token), orderId, buyerId, fileId]);
    return result.rowCount === 1 ? token : undefined;
  }

  async resolveGrant(token: string, buyerId: string) {
    const result = await this.pool.query<{ key: string; name: string; mediaType: string }>(`
      SELECT COALESCE(f.storage_key,l.storage_key) AS key,
        COALESCE(f.original_name,l.number || '.pdf') AS name,
        COALESCE(f.media_type,'application/pdf') AS "mediaType"
      FROM download_grants g JOIN orders o ON o.id=g.order_id
      LEFT JOIN order_files ofl ON ofl.order_id=o.id AND ofl.file_id=g.file_id
      LEFT JOIN product_files f ON f.id=ofl.file_id AND f.visibility='private'
      LEFT JOIN licenses l ON g.file_id IS NULL AND l.order_id=o.id AND l.status='ready'
      WHERE g.token_hash=$1 AND o.account_id=$2 AND o.status='paid' AND g.expires_at>now()
        AND (f.id IS NOT NULL OR l.order_id IS NOT NULL)`, [tokenHash(token), buyerId]);
    return result.rows[0];
  }
}
