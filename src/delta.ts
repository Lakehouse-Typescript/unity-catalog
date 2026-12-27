import { isStorageLocationWithin } from 'iceberg-typescript/server';
import { CatalogError, conflict, invalid, method, missing } from './errors.js';
import { columns, int, object, properties, str } from './validate.js';
import { rawAccess, updateColumns } from './governance.js';
import { location } from './locations.js';
import type { Session } from './store.js';
import type { Row } from './types.js';

export async function delta(s: Session, verb: string, b: Row) {
  const e = await s.byId(str(b.table_id, 'table_id'));
  if (e.kind !== 'table' || e.details.data_source_format !== 'DELTA') missing('Expected a Delta table');
  await s.use(e);
  await s.require(e, 'SELECT');
  rawAccess(s, e);
  if (location(b.table_uri) !== e.location) invalid('Table URI mismatch');
  const state = e.internal;
  if (verb === 'GET') {
    const start = int(b.start_version, 'start_version');
    const end = int(b.end_version ?? Number.MAX_SAFE_INTEGER, 'end_version', start);
    const rows = await s.sql.query<{ data: string }>(
      `SELECT data FROM uc_commits WHERE table_id=? AND version>=? AND version<=? ORDER BY version LIMIT 1000`,
      e.id,
      start,
      end,
    );
    return { commits: rows.map((r) => JSON.parse(r.data)), latest_table_version: state.deltaVersion ?? -1 };
  }
  if (verb !== 'POST') method();
  await s.require(e, 'MODIFY');
  if (b.commit_info === undefined && (b.latest_backfilled_version === undefined || b.uniform || b.metadata))
    invalid('Expected a commit or a backfill');
  if (b.commit_info !== undefined) {
    const info = object(b.commit_info, 'commit_info');
    const v = int(info.version, 'version');
    const file = str(info.file_name, 'file_name');
    if (/[\\/]/.test(file) || file === '..') invalid('Expected a commit filename');
    for (const k of ['timestamp', 'file_size', 'file_modification_timestamp']) int(info[k], k);
    if (state.deltaVersion !== undefined && v <= state.deltaVersion) {
      const [old] = await s.sql.query<{ file_name: string }>(
        'SELECT file_name FROM uc_delta_receipts WHERE table_id=? AND version=?',
        e.id,
        v,
      );
      if (old?.file_name === file) return {};
      conflict('Delta version already committed');
    }
    if (state.deltaVersion !== undefined && v !== state.deltaVersion + 1)
      invalid('Expected the next Delta version');
    if (b.metadata !== undefined) {
      const m = object(b.metadata);
      if (m.description !== undefined) e.details.comment = str(m.description, 'description');
      if (m.schema !== undefined) updateColumns(e, columns(object(m.schema).columns));
      if (m.properties !== undefined) e.details.properties = properties(object(m.properties).properties);
    }
    if (b.uniform !== undefined) {
      const u = object(object(b.uniform).iceberg);
      if (int(u.converted_delta_version, 'converted_delta_version') !== v)
        invalid('Conversion version mismatch');
      if (
        u.base_converted_delta_version !== undefined &&
        int(u.base_converted_delta_version, 'base_converted_delta_version') !== state.converted
      )
        conflict('Conversion base changed');
      const stamp = str(u.converted_delta_timestamp, 'converted_delta_timestamp');
      if (!/^[1-9]\d{3}-\d\d-\d\dT.*Z$/.test(stamp) || !Number.isFinite(Date.parse(stamp)))
        invalid('Expected UTC conversion timestamp');
      const pointer = location(u.metadata_location);
      if (!isStorageLocationWithin(e.location!, pointer)) invalid('Metadata must be within the table');
      state.iceberg = pointer;
      state.converted = v;
    }
    await s.sql.run(
      'INSERT INTO uc_commits (table_id,version,data) VALUES (?,?,?)',
      e.id,
      v,
      JSON.stringify(info),
    );
    // Backfill drains the queue while the idempotency record lives with the table.
    await s.sql.run(
      'INSERT INTO uc_delta_receipts(table_id,version,file_name) VALUES (?,?,?)',
      e.id,
      v,
      file,
    );
    state.deltaVersion = v;
  }
  if (b.latest_backfilled_version !== undefined) {
    const v = int(b.latest_backfilled_version, 'latest_backfilled_version');
    if (v > (state.deltaVersion ?? -1)) invalid('Backfill exceeds latest commit');
    state.backfilled = Math.max(state.backfilled ?? -1, v);
    await s.sql.run('DELETE FROM uc_commits WHERE table_id=? AND version<=?', e.id, v);
  }
  const [count] = await s.sql.query<{ n: number }>(
    'SELECT COUNT(*) AS n FROM uc_commits WHERE table_id=?',
    e.id,
  );
  if (Number(count!.n) > 1000)
    throw new CatalogError(429, 'RESOURCE_EXHAUSTED', 'Backfill committed versions first');
  await s.save(e, b.commit_info === undefined ? 'backfill' : 'commit');
  return {};
}
