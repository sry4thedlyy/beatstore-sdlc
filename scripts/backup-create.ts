import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { config } from '../src/server/config.js';
import { openDatabase } from '../src/server/infrastructure/database.js';
import { createBackup } from '../src/server/infrastructure/backup.js';

const directory = path.resolve('.local/backups');
await mkdir(directory, { recursive: true });
const target = path.join(directory, 'copy-' + randomUUID());
const db = await openDatabase();
try {
  const result = await createBackup(db.pool, path.join(config.dataDir, 'storage'), target);
  console.log(JSON.stringify({ directory: target, ...result }));
} finally { await db.close(); }
