import { createHash } from 'node:crypto';
import type { SQL } from './database.js';
import { pathToFileURL } from 'node:url';
import { isAbsolute } from 'node:path';
import {
  normalizeStorageLocation,
  isStorageLocationWithin,
  storageLocationsOverlap,
  storageLocationPrefixEntries,
} from 'iceberg-typescript/server';
import { conflict, denied, invalid } from './errors.js';
import type { Session, Entity } from './store.js';
import type { Privilege } from './types.js';
import { str } from './validate.js';

export function location(value: unknown): string {
  let text = str(value, 'storage location', 2048);
  if (isAbsolute(text)) text = pathToFileURL(text).href;
  if (
    !/^(s3|s3a|gs|abfs|abfss|wasbs|file):\/\//i.test(text) ||
    /[?#\\\p{Cc}]/u.test(text) ||
    /%(2e|2f|5c|25|00)/i.test(text) ||
    /(^|\/)\.{1,2}(\/|$)/.test(text)
  )
    invalid('Invalid storage URI');
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    invalid('Invalid storage URI');
  }
  if (
    url.password ||
    url.port ||
    ((url.username || text.includes('@')) && !['abfss:', 'abfs:', 'wasbs:'].includes(url.protocol))
  )
    invalid('Expected a storage URI without credentials');
  if (url.protocol !== 'file:' && !url.hostname) invalid('Expected a storage host');
  if (url.pathname.includes('//')) invalid('Empty storage path segment');
  const parsed = normalizeStorageLocation(text);
  if (!parsed || parsed.hasEncodedParentSegment) invalid('Invalid storage location');
  if (url.protocol === 'file:' && url.pathname === '/') invalid('Choose a warehouse directory');
  return text.replace(/\/+$/, '') || invalid('Expected a storage path');
}
export async function managedRoot(s: Session, parent: Entity): Promise<string> {
  if (parent.location) return parent.location;
  if (parent.kind === 'schema') return managedRoot(s, await s.parent(parent));
  return s.warehouse;
}
export async function managed(s: Session, parent: Entity, kind: string, id: string) {
  const root = await managedRoot(s, parent);
  return location(`${root}/__unitystorage/${kind}/${id}`);
}
export async function externalLocation(s: Session, url: string) {
  return (await s.find("kind='external_location'")).find((e) => isStorageLocationWithin(e.location!, url));
}
export async function allowExternal(s: Session, url: string, access: Privilege) {
  if (s.user.admin) return;
  const ext = await externalLocation(s, url);
  if (!ext) denied('A registered external location is required');
  await s.require(ext, access);
}
// Use the same alias and path boundaries as Iceberg. Fixed-size keys also fit
// PostgreSQL indexes for long, multibyte object names.
function prefixes(url: string) {
  const entries = storageLocationPrefixEntries(url);
  if (!entries?.length) invalid('Unable to resolve storage location');
  return entries.map(({ key, isRoot }) => ({ key: createHash('sha256').update(key).digest('hex'), isRoot }));
}

export async function indexLocation(sql: SQL, id: string, kind: string, url: string | null) {
  if (!url || !['table', 'staging', 'iceberg_draft', 'volume', 'registered_model'].includes(kind)) return;
  const entries = prefixes(url);
  for (let i = 0; i < entries.length; i += 250) {
    const batch = entries.slice(i, i + 250);
    await sql.run(
      'INSERT INTO uc_location_prefixes (prefix,is_root,object_id) VALUES ' +
        batch.map(() => '(?,?,?)').join(','),
      ...batch.flatMap((p) => [p.key, Number(p.isRoot), id]),
    );
  }
}

export async function exclusive(s: Session, url: string) {
  const entries = prefixes(url);
  const roots = entries.filter((p) => p.isRoot).map((p) => p.key);
  // An existing directory can be below a new root, or be one of its ancestors.
  const keys = entries.map((p) => p.key);
  const marks = (list: string[]) => list.map(() => '?').join(',');
  const rows = await s.sql.query<{ location: string }>(
    `SELECT location FROM uc_objects WHERE id IN (
      SELECT object_id FROM uc_location_prefixes WHERE prefix IN (${marks(roots)})
      UNION ALL
      SELECT object_id FROM uc_location_prefixes WHERE is_root=1 AND prefix IN (${marks(keys)})
    )`,
    ...roots,
    ...keys,
  );
  if (rows.some((row) => storageLocationsOverlap(row.location, url)))
    conflict('Storage location overlaps an existing resource');
}
export async function protectExternalRoot(s: Session, url: string, id: string) {
  for (const ext of await s.find("kind='external_location'")) {
    if (ext.id !== id && storageLocationsOverlap(ext.location!, url)) conflict('External locations overlap');
  }
}
export async function dependents(s: Session, e: Entity) {
  if (e.kind === 'credential')
    return (await s.find("kind='external_location'")).filter((row) => row.details.credential_id === e.id);
  if (e.kind === 'external_location')
    return (await s.find("location IS NOT NULL AND kind<>'external_location'")).filter((r) =>
      isStorageLocationWithin(e.location!, r.location!),
    );
  return [];
}
