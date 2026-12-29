import type { PGlite } from '@electric-sql/pglite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface QueryResult<T> {
  rows: T[];
}

/** Anything that can run a parameterised query ($1, $2, …). */
export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
}

export interface Db extends Queryable {
  /** Runs several statements with no parameters, such as a migration file. */
  exec(sql: string): Promise<void>;
  /** Runs fn in a transaction: commits if it resolves, rolls back if it throws. */
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** PGlite: PostgreSQL compiled to WebAssembly, for local development and tests. In memory unless dataDir is given. */
export async function openPglite(dataDir?: string): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite');
  return fromPglite(dataDir ? new PGlite(dataDir) : new PGlite());
}

/** Wraps a PGlite instance that the caller set up, such as the one in the browser demo. */
export async function fromPglite(pg: PGlite): Promise<Db> {
  await pg.waitReady;
  return {
    query: async <T>(sql: string, params: unknown[] = []) => ({ rows: (await pg.query<T>(sql, params)).rows }),
    exec: async (sql) => void (await pg.exec(sql)),
    transaction: (fn) => pg.transaction((tx) => fn({ query: async <T>(sql: string, params: unknown[] = []) => ({ rows: (await tx.query<T>(sql, params)).rows }) })),
    close: () => pg.close(),
  };
}

/** A PostgreSQL server, for staging and production. */
export async function openPostgres(connectionString: string): Promise<Db> {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString, max: 10 });
  const wrap = (c: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }> }): Queryable => ({
    query: async <T>(sql: string, params: unknown[] = []) => ({ rows: (await c.query(sql, params)).rows as T[] }),
  });
  return {
    ...wrap(pool),
    exec: async (sql) => void (await pool.query(sql)),
    transaction: async (fn) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(wrap(client));
        await client.query('COMMIT');
        return result;
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

/** Opens PostgreSQL when DATABASE_URL is set, otherwise PGlite (in memory, or in dataDir). */
export function openFromEnv(env: NodeJS.ProcessEnv, dataDir?: string): Promise<Db> {
  return env.DATABASE_URL ? openPostgres(env.DATABASE_URL) : openPglite(dataDir);
}

export const MIGRATIONS_DIR = new URL('../../../db/migrations/', import.meta.url).pathname;

/** Applies every db/migrations/*.sql not yet applied, in file-name order. Returns the names applied. */
export async function migrate(db: Db, dir: string = MIGRATIONS_DIR): Promise<string[]> {
  await db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  const done = new Set((await db.query<{ name: string }>('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
  const applied: string[] = [];
  for (const name of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    if (done.has(name)) continue;
    await db.exec(readFileSync(join(dir, name), 'utf8'));
    await db.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
    applied.push(name);
  }
  return applied;
}

/** PostgreSQL error code and message, for mapping database refusals to API responses. */
export function pgError(e: unknown): { code?: string; message: string } {
  const err = e as { code?: string; message?: string };
  return { ...(err.code ? { code: err.code } : {}), message: err.message ?? String(e) };
}
