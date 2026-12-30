import { randomUUID } from 'node:crypto';
import { CatalogError } from './errors.js';
import { indexLocation } from './locations.js';

export type Value = string | number | null;
export interface SQL {
  query<T extends object>(sql: string, ...values: Value[]): Promise<T[]>;
  run(sql: string, ...values: Value[]): Promise<void>;
}
export interface Database {
  transaction<T>(write: boolean, work: (sql: SQL) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

// Keep the index and the seek query on the exact key carried by search page tokens.
export const searchKey = "(full_name||':'||kind)";
export const searchable = "kind NOT IN ('staging','iceberg_draft','metastore','credential')";

const ddl = [
  'CREATE TABLE IF NOT EXISTS uc_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  `CREATE TABLE IF NOT EXISTS uc_objects (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, full_name TEXT NOT NULL,
    parent_id TEXT REFERENCES uc_objects(id) ON DELETE CASCADE, owner TEXT NOT NULL,
    details TEXT NOT NULL, internal TEXT NOT NULL, location TEXT,
    created_by TEXT NOT NULL, created_at BIGINT NOT NULL, updated_by TEXT NOT NULL, updated_at BIGINT NOT NULL,
    UNIQUE(kind,full_name)
  )`,
  "CREATE INDEX IF NOT EXISTS uc_draft_time ON uc_objects(created_at) WHERE kind='iceberg_draft'",
  'CREATE INDEX IF NOT EXISTS uc_children ON uc_objects(parent_id,kind,full_name)',
  `CREATE INDEX IF NOT EXISTS uc_search ON uc_objects(${searchKey}) WHERE ${searchable}`,
  'CREATE INDEX IF NOT EXISTS uc_locations ON uc_objects(location) WHERE location IS NOT NULL',
  `CREATE TABLE IF NOT EXISTS uc_location_prefixes (
    prefix TEXT NOT NULL, is_root INTEGER NOT NULL,
    object_id TEXT REFERENCES uc_objects(id) ON DELETE CASCADE,
    PRIMARY KEY(prefix,is_root,object_id)
  )`,
  'CREATE INDEX IF NOT EXISTS uc_prefix_objects ON uc_location_prefixes(object_id)',
  `CREATE TABLE IF NOT EXISTS uc_grants (
    object_id TEXT REFERENCES uc_objects(id) ON DELETE CASCADE,
    principal TEXT NOT NULL, privilege TEXT NOT NULL, PRIMARY KEY(object_id,principal,privilege)
  )`,
  'CREATE INDEX IF NOT EXISTS uc_grantees ON uc_grants(principal,object_id)',
  'CREATE TABLE IF NOT EXISTS uc_roles (role TEXT PRIMARY KEY)',
  `CREATE TABLE IF NOT EXISTS uc_members (
    role TEXT REFERENCES uc_roles(role) ON DELETE CASCADE, member TEXT NOT NULL, PRIMARY KEY(role,member)
  )`,
  'CREATE INDEX IF NOT EXISTS uc_memberships ON uc_members(member)',
  `CREATE TABLE IF NOT EXISTS uc_versions (
    model_id TEXT REFERENCES uc_objects(id) ON DELETE CASCADE, version INTEGER NOT NULL,
    data TEXT NOT NULL, PRIMARY KEY(model_id,version)
  )`,
  `CREATE TABLE IF NOT EXISTS uc_commits (
    table_id TEXT REFERENCES uc_objects(id) ON DELETE CASCADE, version BIGINT NOT NULL,
    data TEXT NOT NULL, PRIMARY KEY(table_id,version)
  )`,
  `CREATE TABLE IF NOT EXISTS uc_delta_receipts (
    table_id TEXT REFERENCES uc_objects(id) ON DELETE CASCADE, version BIGINT NOT NULL,
    file_name TEXT NOT NULL, PRIMARY KEY(table_id,version)
  )`,
  `CREATE TABLE IF NOT EXISTS uc_audit (
    id TEXT PRIMARY KEY, ts BIGINT NOT NULL, principal TEXT NOT NULL, action TEXT NOT NULL,
    kind TEXT NOT NULL, target TEXT NOT NULL, object_id TEXT NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS uc_audit_time ON uc_audit(ts,id)',
  'CREATE INDEX IF NOT EXISTS uc_audit_target_time ON uc_audit(target,ts,id)',
  `CREATE TABLE IF NOT EXISTS uc_lineage (
    id TEXT PRIMARY KEY, ts BIGINT NOT NULL, event TEXT NOT NULL, pending INTEGER NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS uc_lineage_queue ON uc_lineage(pending,ts,id)',
  'CREATE INDEX IF NOT EXISTS uc_lineage_time ON uc_lineage(ts,id)',
  `CREATE TABLE IF NOT EXISTS uc_datasets (
    event_id TEXT REFERENCES uc_lineage(id) ON DELETE CASCADE,
    namespace TEXT NOT NULL, dataset TEXT NOT NULL, direction TEXT NOT NULL,
    PRIMARY KEY(event_id,namespace,dataset,direction)
  )`,
  'CREATE INDEX IF NOT EXISTS uc_datasets_by_name ON uc_datasets(dataset,namespace)',
];
async function upgradeV1(sql: SQL) {
  let after = '';
  for (;;) {
    const batch = await sql.query<{ id: string; kind: string; location: string }>(
      'SELECT id,kind,location FROM uc_objects WHERE location IS NOT NULL AND id>? ORDER BY id LIMIT 250',
      after,
    );
    if (!batch.length) break;
    for (const row of batch) await indexLocation(sql, row.id, row.kind, row.location);
    after = batch.at(-1)!.id;
  }
  // Only outstanding commits are recoverable from a version-one database.
  let table = '';
  let version = -1;
  for (;;) {
    const batch = await sql.query<{ table_id: string; data: string }>(
      'SELECT table_id,data FROM uc_commits WHERE table_id>? OR (table_id=? AND version>?) ORDER BY table_id,version LIMIT 250',
      table,
      table,
      version,
    );
    if (!batch.length) break;
    const receipts = batch.map(({ table_id, data }) => {
      const info = JSON.parse(data);
      return [table_id, Number(info.version), String(info.file_name)] as const;
    });
    await sql.run(
      'INSERT INTO uc_delta_receipts(table_id,version,file_name) VALUES ' +
        receipts.map(() => '(?,?,?)').join(','),
      ...receipts.flat(),
    );
    [table, version] = receipts.at(-1)!;
  }
  await sql.run("UPDATE uc_meta SET value='2' WHERE key='schema_version'");
}

async function init(db: Database) {
  await db.transaction(true, async (sql) => {
    for (const statement of ddl) await sql.run(statement);
    await sql.run("INSERT INTO uc_meta VALUES ('schema_version', '2') ON CONFLICT DO NOTHING");
    const [row] = await sql.query<{ value: string }>("SELECT value FROM uc_meta WHERE key='schema_version'");
    if (row?.value === '1') await upgradeV1(sql);
    else if (row?.value !== '2') throw new Error('Unsupported metastore schema version');
    const now = Date.now();
    await sql.run(
      `INSERT INTO uc_objects (id,kind,full_name,parent_id,owner,details,internal,created_by,created_at,updated_by,updated_at)
      VALUES (?, 'metastore', 'metastore', NULL, '', '{}','{}','system',?,'system',?) ON CONFLICT DO NOTHING`,
      randomUUID(),
      now,
      now,
    );
  });
}
function serial() {
  let tail = Promise.resolve();
  return function queue<T>(work: () => Promise<T>) {
    const result = tail.then(work);
    tail = result.then(
      () => {},
      () => {},
    );
    return result;
  };
}
// A synchronous SQLite connection must never wait for another local connection
// whose transaction needs a turn of this same event loop to finish.
const queues = new Map<string, { queue: ReturnType<typeof serial>; users: number }>();
async function sqlite(path: string): Promise<Database> {
  const { DatabaseSync } = await import('node:sqlite');
  const { realpathSync } = await import('node:fs');
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;');
  const key = path === ':memory:' ? randomUUID() : realpathSync(path);
  const entry = queues.get(key) ?? { queue: serial(), users: 0 };
  entry.users++;
  queues.set(key, entry);
  const sql: SQL = {
    async query<T extends object>(statement: string, ...values: Value[]) {
      return db.prepare(statement).all(...values) as T[];
    },
    async run(statement, ...values) {
      db.prepare(statement).run(...values);
    },
  };
  return {
    transaction(write, work) {
      return entry.queue(async () => {
        db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
        try {
          const result = await work(sql);
          db.exec('COMMIT');
          return result;
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      });
    },
    close() {
      return entry.queue(async () => {
        db.close();
        if (!--entry.users) queues.delete(key);
      });
    },
  };
}

async function postgres(connectionString: string): Promise<Database> {
  const { Pool } = (await import('pg')).default;
  const pool = new Pool({ connectionString });
  function bind(statement: string) {
    let index = 0;
    return statement.replaceAll('?', () => '$' + ++index);
  }
  return {
    async transaction(write, work) {
      const client = await pool.connect();
      const sql: SQL = {
        async query<T extends object>(statement: string, ...values: Value[]) {
          return (await client.query(bind(statement), values)).rows as T[];
        },
        async run(statement, ...values) {
          await client.query(bind(statement), values);
        },
      };
      let broken = false;
      try {
        await client.query(write ? 'BEGIN' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        // Lock before reading any state so permissions, path allocation and
        // multi-object mutations observe the same committed writer ordering.
        if (write)
          await client.query(
            "SELECT pg_advisory_xact_lock(hashtext(current_database()),hashtext('unity_catalog'))",
          );
        const result = await work(sql);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        try {
          await client.query('ROLLBACK');
        } catch {
          broken = true;
        }
        throw error;
      } finally {
        client.release(broken);
      }
    },
    close: () => pool.end(),
  };
}
export async function openDatabase(path: string): Promise<Database> {
  const db = await (/^postgres(ql)?:\/\//.test(path) ? postgres(path) : sqlite(path));
  try {
    await init(db);
  } catch (error) {
    await db.close();
    throw error;
  }
  let closed = false;
  return {
    transaction(write, work) {
      if (closed) throw new CatalogError(503, 'UNAVAILABLE', 'Catalog is closed');
      return db.transaction(write, work);
    },
    async close() {
      if (!closed) {
        closed = true;
        await db.close();
      }
    },
  };
}
