import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';

export type Params = any[] | any;

export interface QueryClient {
  one<T = any>(text: string, params?: Params): Promise<T | undefined>;
  many<T = any>(text: string, params?: Params): Promise<T[]>;
  execute(text: string, params?: Params): Promise<number>;
  exec(text: string): Promise<void>;
}

function normalize(params?: Params): any[] {
  if (params === undefined || params === null) return [];
  return Array.isArray(params) ? params : [params];
}

let sqlite: DatabaseSync | null = null;
let pool: any = null;
let driver: 'sqlite' | 'postgres' = 'sqlite';

function pgPlaceholders(text: string): string {
  let i = 0;
  return text.replace(/\?/g, () => `$${++i}`);
}

function wrapSqlite(db: DatabaseSync): QueryClient {
  const norm = (params?: Params) => normalize(params).map((p) => (p === undefined ? null : p));
  return {
    async one<T>(text: string, params?: Params): Promise<T | undefined> {
      return db.prepare(text).get(...norm(params)) as T | undefined;
    },
    async many<T>(text: string, params?: Params): Promise<T[]> {
      return db.prepare(text).all(...norm(params)) as T[];
    },
    async execute(text: string, params?: Params): Promise<number> {
      return Number(db.prepare(text).run(...norm(params)).changes);
    },
    async exec(text: string): Promise<void> {
      db.exec(text);
    },
  };
}

function wrapPg(client: any): QueryClient {
  return {
    async one<T>(text: string, params?: Params): Promise<T | undefined> {
      const res = await client.query(pgPlaceholders(text), normalize(params));
      return res.rows[0] as T | undefined;
    },
    async many<T>(text: string, params?: Params): Promise<T[]> {
      const res = await client.query(pgPlaceholders(text), normalize(params));
      return res.rows as T[];
    },
    async execute(text: string, params?: Params): Promise<number> {
      const res = await client.query(pgPlaceholders(text), normalize(params));
      return Number(res.rowCount ?? 0);
    },
    async exec(text: string): Promise<void> {
      await client.query(text);
    },
  };
}

export async function initSql(): Promise<QueryClient> {
  driver = config.dbDriver;
  if (driver === 'postgres') {
    const mod: any = await import('pg');
    const PgPool = mod.default?.Pool ?? mod.Pool ?? mod.default ?? mod;
    pool = new PgPool({ connectionString: config.databaseUrl, max: config.pgPoolMax, idleTimeoutMillis: 30_000 });
    await pool.query('SELECT 1');
    console.log('[db] PostgreSQL connected');
    return wrapPg(pool);
  }
  fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
  sqlite = new DatabaseSync(config.dbPath);
  sqlite.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  console.log(`[db] SQLite WAL at ${config.dbPath}`);
  return wrapSqlite(sqlite);
}

export async function withTransaction<T>(fn: (tx: QueryClient) => Promise<T>): Promise<T> {
  if (driver === 'postgres') {
    const client = await pool.connect();
    const tx = wrapPg(client);
    try {
      await client.query('BEGIN');
      const result = await fn(tx);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
  const db = sqlite!;
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = await fn(wrapSqlite(db));
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export async function closeSql(): Promise<void> {
  if (pool) { await pool.end(); pool = null; }
  if (sqlite) { sqlite.close(); sqlite = null; }
}

export function activeDriver() { return driver; }
