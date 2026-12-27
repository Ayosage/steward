import { PGlite } from '@electric-sql/pglite'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'
import type { Db } from '../../src/db/index.js'
import * as schema from '../../src/db/schema.js'

/** One in-process Postgres per test file: starting one costs about a second, emptying it a few milliseconds. */
let shared: Promise<Db> | undefined

async function start(): Promise<Db> {
  const db = drizzle(new PGlite(), { schema })
  await migrate(db, { migrationsFolder: 'drizzle' })
  // PgliteDatabase and NodePgDatabase share the query API; services only see `Db`.
  return db as unknown as Db
}

/** An empty, migrated database with ids starting at 1. Call it once per test. */
export async function testDb(): Promise<Db> {
  const db = await (shared ??= start())
  await db.execute(sql`
    do $$ declare t text; begin
      for t in select quote_ident(tablename) from pg_tables where schemaname = 'public' loop
        execute 'truncate table ' || t || ' restart identity cascade';
      end loop;
    end $$`)
  return db
}

/** Records every query made through the returned handle, so a test can prove work happened, or did not. */
export function countingDb(db: Db): { db: Db; calls: string[] } {
  const calls: string[] = []
  const watched = new Set(['select', 'insert', 'update', 'delete', 'execute', 'transaction'])
  const proxied = new Proxy(db as object, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (typeof value === 'function' && typeof prop === 'string' && watched.has(prop)) {
        return (...args: unknown[]) => {
          calls.push(prop)
          return (value as (...a: unknown[]) => unknown).apply(target, args)
        }
      }
      return value
    },
  })
  return { db: proxied as Db, calls }
}
