import { createHash } from 'node:crypto';
import type { Value } from './database.js';
import { denied, invalid } from './errors.js';
import type { Session } from './store.js';
import type { AuditEvent } from './types.js';
import { int, pageCursor, str } from './validate.js';

interface EventKey {
  id: string;
  ts: string | number;
}

function eventCursor(query: URLSearchParams, scope: (string | null)[]) {
  const limit = int(query.get('max_results') ?? 100, 'max_results', 1, 1000);
  const key = createHash('sha256').update(JSON.stringify(scope)).digest('base64url');
  const { after, token } = pageCursor(query, key);
  const values: Value[] = [];
  if (query.get('page_token')) {
    // OpenLineage timestamps can predate 1970. The ID orders events in the same millisecond.
    const match = /^(-?\d+):([0-9a-f-]+)$/.exec(after);
    if (!match || !Number.isSafeInteger(Number(match[1])) || token(after) !== query.get('page_token'))
      invalid('Invalid event cursor');
    values.push(Number(match[1]), match[2]!);
  }
  return {
    tail: (after ? ' AND (ts,id) < (?,?)' : '') + ' ORDER BY ts DESC,id DESC LIMIT ?',
    values: [...values, limit + 1],
    page<T extends EventKey, E>(rows: T[], decode: (row: T) => E) {
      const events = rows.slice(0, limit).map(decode);
      if (rows.length <= limit) return { events };
      const last = rows[limit - 1]!;
      return { events, next_page_token: token(last.ts + ':' + last.id) };
    },
  };
}

export async function audit(s: Session, query: URLSearchParams) {
  if (!s.user.admin) denied();
  const target = query.get('target') || null;
  const cursor = eventCursor(query, ['audit', target]);
  const rows = await s.sql.query<Omit<AuditEvent, 'ts'> & EventKey>(
    'SELECT * FROM uc_audit WHERE ' + (target ? 'target=?' : '1=1') + cursor.tail,
    ...(target ? [target] : []),
    ...cursor.values,
  );
  return cursor.page(rows, (row) => ({ ...row, ts: Number(row.ts) }));
}

export async function lineage(s: Session, query: URLSearchParams) {
  if (!s.user.admin) denied();
  const dataset = str(query.get('dataset'), 'dataset');
  const namespace = query.get('namespace') || null;
  const cursor = eventCursor(query, ['lineage', dataset, namespace]);
  // Start from the dataset index for sparse lookups. On subsequent pages seek in
  // time order so large histories don't sort every matching event again.
  const filter = 'dataset=?' + (namespace ? ' AND namespace=?' : '');
  const match = query.get('page_token')
    ? `EXISTS (SELECT 1 FROM uc_datasets WHERE event_id=uc_lineage.id AND ${filter})`
    : `id IN (SELECT event_id FROM uc_datasets WHERE ${filter})`;
  const rows = await s.sql.query<EventKey & { event: string }>(
    'SELECT id,ts,event FROM uc_lineage WHERE ' + match + cursor.tail,
    dataset,
    ...(namespace ? [namespace] : []),
    ...cursor.values,
  );
  return cursor.page(rows, (row) => JSON.parse(row.event));
}
