import { migrate, openFromEnv, type Db } from '../../packages/db/src/index.ts';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

/** PostgreSQL when DATABASE_URL is set; otherwise the local development database in .data/pglite. */
export async function openDb(): Promise<Db> {
  let dataDir: string | undefined;
  if (!process.env.DATABASE_URL) {
    dataDir = join(process.cwd(), '.data', 'pglite');
    mkdirSync(dataDir, { recursive: true });
  }
  const db = await openFromEnv(process.env, dataDir);
  await migrate(db);
  return db;
}

export function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
