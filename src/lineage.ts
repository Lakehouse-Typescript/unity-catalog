import { createHash, randomUUID } from 'node:crypto';
import { assertValidOpenLineageEvent, createRunEvent, type OpenLineageEvent } from 'openlineage';
import type { Database, SQL, Value } from './database.js';
import type { Entity, Session } from './store.js';
import type { CatalogOptions } from './types.js';
import { denied, invalid } from './errors.js';
import { int } from './validate.js';

// Four parameters per row keep each statement under 999 SQLite bind variables.
const batchSize = 200;

function encode(event: OpenLineageEvent) {
  const ts = Date.parse(event.eventTime);
  if (!Number.isFinite(ts)) invalid('Invalid eventTime');
  const json = JSON.stringify(event);
  const id = createHash('sha256').update(json).digest('hex');
  return { event, id, ts, json };
}

async function insert(sql: SQL, target: string, rows: Value[][]) {
  if (!rows.length) return;
  const placeholders = rows.map(() => '(?,?,?,?)').join(',');
  await sql.run(`INSERT INTO ${target} VALUES ${placeholders} ON CONFLICT DO NOTHING`, ...rows.flat());
}

async function persist(sql: SQL, events: ReturnType<typeof encode>[], pending: boolean) {
  await insert(
    sql,
    'uc_lineage (id,ts,event,pending)',
    events.map(({ id, ts, json }) => [id, ts, json, pending ? 1 : 0]),
  );
  // One event may reference more datasets than fit in a single statement.
  const rows: string[][] = [];
  const target = 'uc_datasets (event_id,namespace,dataset,direction)';
  for (const { id, event } of events) {
    const groups =
      'dataset' in event
        ? { dataset: [event.dataset] }
        : { input: event.inputs ?? [], output: event.outputs ?? [] };
    for (const [direction, datasets] of Object.entries(groups)) {
      for (const dataset of datasets) {
        rows.push([id, dataset.namespace, dataset.name, direction]);
        if (rows.length === batchSize) {
          await insert(sql, target, rows);
          rows.length = 0;
        }
      }
    }
  }
  await insert(sql, target, rows);
}
export async function recordChange(s: Session, e: Entity, action: string) {
  const namespace = 'unity://' + (await s.get('metastore', 'metastore')).id;
  const event = createRunEvent({
    producer: 'https://www.npmjs.com/package/unity-catalog',
    eventType: 'COMPLETE',
    run: { runId: randomUUID() },
    job: { namespace, name: 'table.' + action },
    outputs: [{ namespace, name: e.full_name }],
  });
  await persist(s.sql, [encode(event)], !!s.options.lineage);
}

function checkedEvent(s: Session, value: unknown) {
  if (!s.user.admin) denied();
  try {
    assertValidOpenLineageEvent(value);
  } catch {
    invalid('Invalid OpenLineage event');
  }
  return encode(value);
}

export async function ingest(s: Session, value: unknown) {
  const event = checkedEvent(s, value);
  await persist(s.sql, [event], false);
  return { id: event.id };
}

export async function ingestBatch(s: Session, values: unknown[]) {
  for (let i = 0; i < values.length; i += batchSize) {
    const events = values.slice(i, i + batchSize).map((value) => checkedEvent(s, value));
    await persist(s.sql, events, false);
  }
}

export async function flush(db: Database, sink: CatalogOptions['lineage'], limit = 100) {
  if (!sink) return 0;
  const rows = await db.transaction(false, (sql) =>
    sql.query<{ id: string; event: string }>(
      'SELECT id,event FROM uc_lineage WHERE pending=1 ORDER BY ts,id LIMIT ?',
      int(limit, 'limit', 1, 10000),
    ),
  );
  let count = 0;
  for (const row of rows) {
    await sink.emit(JSON.parse(row.event));
    await db.transaction(true, (sql) => sql.run('UPDATE uc_lineage SET pending=0 WHERE id=?', row.id));
    count++;
  }
  return count;
}
