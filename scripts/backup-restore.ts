import 'dotenv/config';
import { mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const sourceArg = process.argv[2];
if (!sourceArg) throw new Error('Укажите каталог резервной копии после --.');
if (process.env.DATABASE_URL) throw new Error('Уберите DATABASE_URL. Восстановление создаёт отдельный локальный кластер.');
const source = await realpath(sourceArg);
const restores = path.resolve('.local/restores');
await mkdir(restores, { recursive: true });
const target = path.join(restores, 'restored-' + randomUUID());
await mkdir(target);
process.env.DATA_DIR = target;
process.env.LOCAL_PG_PORT = process.env.BEATSTORE_RESTORE_PORT || '55436';

const { openDatabase } = await import('../src/server/infrastructure/database.js');
const { migrate } = await import('../src/server/infrastructure/migrations.js');
const { restoreBackup } = await import('../src/server/infrastructure/backup.js');
const db = await openDatabase();
try {
  await migrate(db.pool);
  const result = await restoreBackup(db.pool, source, path.join(target, 'storage'));
  console.log(JSON.stringify({ directory: target, port: process.env.LOCAL_PG_PORT, ...result }));
} finally { await db.close(); }
