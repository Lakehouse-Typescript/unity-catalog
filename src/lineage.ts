import { createHash, randomUUID } from 'node:crypto';
import { assertValidOpenLineageEvent, createRunEvent, type OpenLineageEvent } from 'openlineage';
import type { Database, SQL } from './database.js';
import type { Entity, Session } from './store.js';
import type { CatalogOptions } from './types.js';
import { denied, invalid } from './errors.js';
import { int, str } from './validate.js';

async function persist(sql: SQL, event: OpenLineageEvent, pending: boolean) {
  const json = JSON.stringify(event);
  const id = createHash('sha256').update(json).digest('hex');
  await sql.run(
    'INSERT INTO uc_lineage (id,ts,event,pending) VALUES (?,?,?,?) ON CONFLICT DO NOTHING',
    id,
    Date.parse(event.eventTime),
    json,
    pending ? 1 : 0,
  );
  for (const [direction, datasets] of Object.entries(
    'dataset' in event
      ? { dataset: [event.dataset] }
      : { input: event.inputs ?? [], output: event.outputs ?? [] },
  )) {
    for (const dataset of datasets) {
      await sql.run(
        'INSERT INTO uc_datasets (event_id,namespace,dataset,direction) VALUES (?,?,?,?) ON CONFLICT DO NOTHING',
        id,
        dataset.namespace,
        dataset.name,
        direction,
      );
    }
  }
  return { id };
}
export async function recordChange(s: Session, e: Entity, action: string) {
  const namespace = 'unity://' + (await s.get('metastore', 'metastore')).id;
  await persist(
    s.sql,
    createRunEvent({
      producer: 'https://www.npmjs.com/package/unity-catalog',
      eventType: 'COMPLETE',
      run: { runId: randomUUID() },
      job: { namespace, name: 'table.' + action },
      outputs: [{ namespace, name: e.full_name }],
    }),
    !!s.options.lineage,
  );
}
export async function ingest(s: Session, value: unknown) {
  if (!s.user.admin) denied();
  try {
    assertValidOpenLineageEvent(value);
  } catch {
    invalid('Invalid OpenLineage event');
  }
  if (!Number.isFinite(Date.parse(value.eventTime))) invalid('Invalid eventTime');
  return persist(s.sql, value, false);
}
export async function lineage(s: Session, query: URLSearchParams) {
  if (!s.user.admin) denied();
  const dataset = str(query.get('dataset'), 'dataset');
  const namespace = query.get('namespace');
  const rows = await s.sql.query<{ event: string }>(
    `SELECT event FROM uc_lineage WHERE id IN
    (SELECT event_id FROM uc_datasets WHERE dataset=? ${namespace ? 'AND namespace=?' : ''})
    ORDER BY ts DESC,id DESC LIMIT ?`,
    dataset,
    ...(namespace ? [namespace] : []),
    int(query.get('max_results') ?? 100, 'max_results', 1, 1000),
  );
  return { events: rows.map((r) => JSON.parse(r.event)) };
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
