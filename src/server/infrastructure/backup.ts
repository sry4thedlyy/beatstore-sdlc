import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type pg from 'pg';

const tables = [
  'accounts', 'license_templates', 'products', 'product_files', 'purchase_variants', 'variant_files',
  'orders', 'order_files', 'payment_attempts', 'licenses', 'demo_seed_state',
] as const;
type Table = typeof tables[number];
type Row = Record<string, unknown>;
interface FileRecord { key: string; sha256: string }
interface Snapshot {
  format: 'beatstore-backup-v1';
  migrations: { name: string; checksum: string }[];
  rows: Record<Table, Row[]>;
  files: FileRecord[];
}

function filePath(root: string, key: string) {
  if (!/^(?:public|private)\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*\/[a-zA-Z0-9_.-]+$/.test(key) ||
      key.split('/').some(segment => segment === '.' || segment === '..')) throw new Error('Некорректный ключ файла в копии.');
  return path.join(root, ...key.split('/'));
}

async function copyAsset(source: string, target: string, key: string) {
  const sourceRoot = await realpath(source);
  const from = await realpath(filePath(sourceRoot, key));
  const rel = path.relative(sourceRoot, from);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('Файл выходит за пределы хранилища.');
  const to = filePath(target, key);
  await mkdir(path.dirname(to), { recursive: true });
  await copyFile(from, to);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(to)) hash.update(chunk);
  return hash.digest('hex');
}

async function migrationState(db: pg.Pool | pg.PoolClient) {
  return (await db.query<Snapshot['migrations'][number]>('SELECT name,checksum FROM schema_migrations ORDER BY name')).rows;
}

export async function createBackup(pool: pg.Pool, storage: string, destination: string) {
  await mkdir(destination, { recursive: false, mode: 0o700 });
  const client = await pool.connect();
  const rows = {} as Snapshot['rows'];
  const snapshot: Snapshot = { format: 'beatstore-backup-v1', rows, migrations: [], files: [] };
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    snapshot.migrations = await migrationState(client);
    for (const table of tables) {
      const result = await client.query<{ exported: Row[] }>(`SELECT COALESCE(json_agg(t),'[]'::json) AS exported FROM ${table} t`);
      rows[table] = result.rows[0]!.exported;
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
  const copied = path.join(destination, 'storage');
  await mkdir(copied);
  for (const record of [...rows.product_files, ...rows.licenses.filter(row => row.status === 'ready')]) {
    const key = String(record.storage_key);
    const sha256 = await copyAsset(storage, copied, key);
    if (record.sha256 && sha256 !== record.sha256) throw new Error('Контрольная сумма материала не совпадает с базой.');
    snapshot.files.push({ key, sha256 });
  }
  await writeFile(path.join(destination, 'manifest.json'), JSON.stringify(snapshot, null, 2), { flag: 'wx', mode: 0o600 });
  return { files: snapshot.files.length, orders: rows.orders.length, licenses: rows.licenses.length };
}

function keysInSnapshot(snapshot: Snapshot) {
  return [
    ...snapshot.rows.product_files.map(row => String(row.storage_key)),
    ...snapshot.rows.licenses.filter(row => row.status === 'ready').map(row => String(row.storage_key)),
  ].sort();
}

export async function restoreBackup(pool: pg.Pool, source: string, storage: string) {
  const snapshot = JSON.parse(await readFile(path.join(source, 'manifest.json'), 'utf8')) as Snapshot;
  if (snapshot.format !== 'beatstore-backup-v1' || !snapshot.rows || !tables.every(table => Array.isArray(snapshot.rows[table])) ||
      JSON.stringify(snapshot.migrations) !== JSON.stringify(await migrationState(pool)) ||
      !Array.isArray(snapshot.files) ||
      JSON.stringify(snapshot.files.map(entry => entry.key).sort()) !== JSON.stringify(keysInSnapshot(snapshot))) {
    throw new Error('Копия повреждена или создана с другой версией миграций.');
  }
  await mkdir(storage, { recursive: false, mode: 0o700 });
  for (const { key, sha256 } of snapshot.files) {
    if (await copyAsset(path.join(source, 'storage'), storage, key) !== sha256) throw new Error('Файл резервной копии повреждён.');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('LOCK TABLE products, accounts IN EXCLUSIVE MODE');
    const occupied = await client.query('SELECT 1 FROM products UNION ALL SELECT 1 FROM accounts LIMIT 1');
    if (occupied.rowCount) throw new Error('Для восстановления нужна отдельная пустая база.');
    for (const table of tables) {
      const records = table === 'products' ? snapshot.rows.products.map(row => ({
        ...row, cover_file_id: null, demo_file_id: null, publication_status: 'draft',
      })) : snapshot.rows[table];
      const onConflict = table === 'license_templates' ? 'ON CONFLICT DO NOTHING' : '';
      await client.query(`INSERT INTO ${table} SELECT * FROM json_populate_recordset(NULL::${table},$1::json) ${onConflict}`, [JSON.stringify(records)]);
    }
    for (const row of snapshot.rows.products) {
      await client.query('UPDATE products SET cover_file_id=$2,demo_file_id=$3,publication_status=$4 WHERE id=$1',
        [row.id, row.cover_file_id, row.demo_file_id, row.publication_status]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
  return { orders: snapshot.rows.orders.length, files: snapshot.files.length, licenses: snapshot.rows.licenses.length };
}
