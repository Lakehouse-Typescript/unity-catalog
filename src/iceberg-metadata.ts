import { randomUUID } from 'node:crypto';
import { mkdir, open, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseMetadata,
  schemaFor,
  stringifyIcebergJson,
  IcebergError,
  type TableMetadata,
} from 'iceberg-typescript/metadata';
import { applyTableCommit, type CommitRequirement, type TableUpdate } from 'iceberg-typescript/rest';
import { isStorageLocationWithin, storageLocationIdentity } from 'iceberg-typescript/server';
import { CatalogError, denied, invalid, missing } from './errors.js';
import { updateColumns } from './governance.js';
import { location } from './locations.js';
import type { Session, Entity } from './store.js';
import { columnTypes, type Column } from './types.js';
import { columns } from './validate.js';

export function checked<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof CatalogError) throw error;
    if (error instanceof IcebergError && error.icebergCode === 'COMMIT_CONFLICT')
      throw new CatalogError(409, 'COMMIT_CONFLICT', error.message);
    invalid(error instanceof IcebergError ? error.message : 'Invalid Iceberg metadata or update');
  }
}
function local(s: Session, url: string) {
  if (!url.startsWith('file:') || !isStorageLocationWithin(s.warehouse, url))
    denied('Local metadata must be inside the configured warehouse');
  return fileURLToPath(url);
}
export async function readMetadata(s: Session, pointer: string) {
  if (!/\.json(\.gz)?$/i.test(pointer)) invalid('Expected an Iceberg metadata JSON file');
  let data: Uint8Array;
  if (s.options.icebergIO) data = await s.options.icebergIO.read(pointer);
  else {
    const file = await open(local(s, pointer), 'r').catch(() => missing('Iceberg metadata file unavailable'));
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 32 * 1024 * 1024) invalid('Invalid metadata file size');
      data = await file.readFile();
    } finally {
      await file.close();
    }
  }
  return checked(() => parseMetadata(data));
}
export function tableColumns(m: TableMetadata) {
  const names: Record<string, string> = {
    timestamptz: 'TIMESTAMP',
    timestamp: 'TIMESTAMP_NTZ',
    uuid: 'STRING',
    fixed: 'BINARY',
    list: 'ARRAY',
  };
  return columns(
    schemaFor(m).fields.map((f, position): Column => {
      const type = typeof f.type === 'string' ? f.type : f.type.type;
      const base = type.split(/[([]/)[0]!;
      return {
        name: f.name,
        position,
        nullable: !f.required,
        type_name: columnTypes.find((t) => t === (names[base] ?? base.toUpperCase())) ?? 'USER_DEFINED_TYPE',
        type_text: typeof f.type === 'string' ? type : stringifyIcebergJson(f.type),
        type_json: stringifyIcebergJson(f.type),
        ...(f.doc && { comment: f.doc }),
      };
    }),
  );
}
export function verifyRoot(e: Entity, m: TableMetadata) {
  if (!e.location || storageLocationIdentity(location(m.location)) !== storageLocationIdentity(e.location))
    invalid('Iceberg table location mismatch');
  for (const key of [
    'write.data.path',
    'write.metadata.path',
    'write.object-storage.path',
    'write.folder-storage.path',
  ]) {
    const path = m.properties?.[key];
    if (path && !isStorageLocationWithin(e.location, location(path)))
      invalid('Iceberg write paths must be within the table');
  }
}
export async function load(s: Session, e: Entity) {
  if (!e.internal.iceberg) missing('Table has no registered Iceberg metadata');
  const m = await readMetadata(s, e.internal.iceberg);
  verifyRoot(e, m);
  return m;
}
export async function publish(s: Session, e: Entity, m: TableMetadata) {
  verifyRoot(e, m);
  updateColumns(e, tableColumns(m));
  const existing = !!e.internal.iceberg;
  const revision = (e.internal.revision ?? (existing ? 0 : -1)) + 1;
  const pointer = location(
    e.location + '/metadata/' + String(revision).padStart(5, '0') + '-' + randomUUID() + '.metadata.json',
  );
  const bytes = Buffer.from(stringifyIcebergJson(m));
  if (s.options.icebergIO) await s.options.icebergIO.write(pointer, bytes);
  else {
    const path = local(s, pointer);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes, { flag: 'wx' });
  }
  e.internal.iceberg = pointer;
  e.internal.revision = revision;
  e.details.properties = m.properties ?? {};
  await s.save(e, existing ? 'commit' : 'metadata');
}

export async function applyUpdates(
  s: Session,
  e: Entity,
  requirements: CommitRequirement[],
  updates: TableUpdate[],
) {
  const previous = await load(s, e);
  const m = checked(() => applyTableCommit(previous, requirements, updates));
  if (updates.length) {
    m['metadata-log'] = [
      ...(previous['metadata-log'] ?? []),
      { 'timestamp-ms': previous['last-updated-ms'], 'metadata-file': e.internal.iceberg! },
    ].slice(-100);
    m['last-updated-ms'] = Math.max(Date.now(), Number(previous['last-updated-ms']) + 1);
    await publish(s, e, m);
  }
  return m;
}
