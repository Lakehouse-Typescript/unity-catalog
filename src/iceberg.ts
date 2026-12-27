import {
  createMetadata,
  stringifyIcebergJson,
  type TableMetadata,
  type Schema,
  type FormatVersion,
  type PartitionSpec,
  type SortOrder,
} from 'iceberg-typescript/metadata';
import { applyTableCreateCommit, type CommitRequirement, type TableUpdate } from 'iceberg-typescript/rest';
import {
  icebergRestEndpointList,
  isStorageLocationWithin,
  matchesIfNoneMatch,
  parseStorageDelegationHeader,
  tableEtag,
  tableResponse,
} from 'iceberg-typescript/server';
import { CatalogError, conflict, invalid, missing, method, denied, unsupported } from './errors.js';
import type { Session, Entity } from './store.js';
import { allowExternal, location } from './locations.js';
import { create, listing, stage, drop, rename, update, draftName } from './resources.js';
import { rawAccess, updateColumns } from './governance.js';
import {
  applyUpdates,
  checked,
  load,
  publish,
  readMetadata,
  tableColumns,
  verifyRoot,
} from './iceberg-metadata.js';
import { icebergCredentials, scopeFor, vend } from './credentials.js';
import { type Row } from './types.js';
import { bool, int, list, name, object, properties, str } from './validate.js';

function ns(value: unknown) {
  const parts = list(value, 'namespace');
  if (parts.length !== 1) invalid('Use a single namespace per schema');
  return name(parts[0]);
}
function identifier(catalog: string, value: unknown) {
  const id = object(value, 'identifier');
  return catalog + '.' + ns(id.namespace) + '.' + name(id.name);
}
function tableBody(full: string) {
  const [catalog_name, schema_name, name] = full.split('.');
  return { catalog_name, schema_name, name, data_source_format: 'ICEBERG', columns: [] };
}
async function register(s: Session, catalog: string, schema: Entity, b: Row) {
  await s.require(schema, 'CREATE TABLE');
  const pointer = location(b['metadata-location']);
  await allowExternal(s, pointer, 'CREATE EXTERNAL TABLE');
  const m = await readMetadata(s, pointer);
  const full = schema.full_name + '.' + name(b.name);
  const existing = await s.lookup('table', full);
  if (existing) {
    if (!bool(b.overwrite ?? false, 'overwrite')) conflict('Table exists');
    if (existing.details.data_source_format !== 'ICEBERG' || existing.details.table_type !== 'EXTERNAL')
      conflict('Expected an external Iceberg table');
    await s.require(existing, 'MANAGE');
    rawAccess(s, existing);
    verifyRoot(existing, m);
    if (!isStorageLocationWithin(existing.location!, pointer)) invalid('Metadata must be within the table');
    existing.internal.iceberg = pointer;
    updateColumns(existing, tableColumns(m));
    existing.details.properties = m.properties ?? {};
    await s.save(existing, 'register');
    return { e: existing, m };
  }
  const e = await create(s, 'table', {
    ...tableBody(full),
    catalog_name: catalog,
    table_type: 'EXTERNAL',
    storage_location: m.location,
    metadata_location: pointer,
    columns: tableColumns(m),
    properties: m.properties,
  });
  verifyRoot(e, m);
  return { e, m };
}
async function createTable(s: Session, schema: Entity, b: Row) {
  const full = schema.full_name + '.' + name(b.name);
  const staged = bool(b['stage-create'] ?? false, 'stage-create');
  let e: Entity;
  if (staged) {
    if (b.location) unsupported('Staged creation uses a managed location');
    e = await stage(s, tableBody(full), true);
  } else
    e = await create(s, 'table', {
      ...tableBody(full),
      table_type: b.location ? 'EXTERNAL' : 'MANAGED',
      storage_location: b.location,
    });
  const props = properties(b.properties ?? {});
  const formatVersion = int(props['format-version'] ?? 2, 'format-version', 1, 4) as FormatVersion;
  delete props['format-version'];
  const m = checked(() =>
    createMetadata(e.location!, object(b.schema, 'schema') as unknown as Schema, {
      formatVersion,
      properties: props,
      ...(b['partition-spec'] !== undefined && { partitionSpec: b['partition-spec'] as PartitionSpec }),
      ...(b['write-order'] !== undefined && { sortOrder: b['write-order'] as SortOrder }),
    }),
  );
  verifyRoot(e, m);
  if (!staged) await publish(s, e, m);
  return { e, m };
}
async function commit(s: Session, catalog: string, full: string, b: Row) {
  if (b.identifier !== undefined && identifier(catalog, b.identifier) !== full)
    invalid('Table identifier mismatch');
  const requirements = list(b.requirements ?? [], 'requirements') as CommitRequirement[];
  const updates = list(b.updates, 'updates') as TableUpdate[];
  if (requirements.some((r) => object(r).type === 'assert-create')) {
    const m = checked(() => applyTableCreateCommit(requirements, updates));
    if (await s.lookup('table', full)) throw new CatalogError(409, 'COMMIT_CONFLICT', 'Table already exists');
    const [draft] = await s.find("kind='iceberg_draft' AND location=?", location(m.location));
    if (!draft || draft.full_name !== draftName(full, draft.id) || draft.created_at <= s.draftCutoff)
      invalid('Invalid or expired Iceberg draft. Start a new create transaction.');
    const e = await create(
      s,
      'table',
      {
        ...tableBody(full),
        table_type: 'MANAGED',
        storage_location: m.location,
      },
      draft,
    );
    await publish(s, e, m);
    return { e, m };
  }
  const e = await s.get('table', full);
  await s.use(e);
  await s.require(e, 'SELECT');
  await s.require(e, 'MODIFY');
  rawAccess(s, e);
  if (e.details.data_source_format !== 'ICEBERG') denied('Converted Delta metadata is read-only');
  const m = await applyUpdates(s, e, requirements, updates);
  return { e, m };
}
function json(value: unknown, etag?: string) {
  return new Response(stringifyIcebergJson(value), {
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...(etag && { etag }) },
  });
}
async function response(s: Session, req: Request, e: Entity, m: TableMetadata, onlyCredentials = false) {
  const pointer = e.internal.iceberg;
  const enrichment = { config: { 'table-location': m.location } };
  const etag = pointer ? tableEtag(pointer, new URL(req.url), enrichment) : undefined;
  if (
    etag &&
    req.method === 'GET' &&
    !onlyCredentials &&
    matchesIfNoneMatch(req.headers.get('if-none-match'), etag)
  )
    return new Response(null, { status: 304, headers: { etag } });
  const delegation = parseStorageDelegationHeader(req.headers.get('x-iceberg-access-delegation'));
  if (onlyCredentials && !s.options.credentials) unsupported('Configure a credential provider');
  if (onlyCredentials || (s.options.credentials && delegation.vended && !delegation.none)) {
    const write = e.details.data_source_format !== 'DELTA' && (await s.can(e, 'MODIFY'));
    const scope = await scopeFor(s, 'temporary-table-credentials', {
      table_id: e.id,
      operation: write ? 'READ_WRITE' : 'READ',
    });
    const issue = async () => {
      const storage = icebergCredentials(await vend(s.options.credentials, scope));
      return json(
        onlyCredentials ? { 'storage-credentials': storage } : tableResponse(m, pointer, storage, enrichment),
        etag,
      );
    };
    // A failed delegation must roll back publication. Reads can release the
    // database transaction before contacting the credential service.
    return req.method === 'POST' ? issue() : issue;
  }
  return json(tableResponse(m, pointer, [], enrichment), etag);
}
async function page(s: Session, cat: string, schema: string | undefined, q: URLSearchParams) {
  const params = new URLSearchParams({
    catalog_name: cat,
    max_results: q.get('pageSize') ?? '100',
    page_token: q.get('pageToken') ?? '',
  });
  if (schema) params.set('schema_name', schema);
  const { values, next_page_token } = await listing(s, schema ? 'table' : 'schema', params, true);
  return {
    ...(schema
      ? { identifiers: values.map((v) => ({ namespace: [schema], name: v.name })) }
      : { namespaces: values.map((v) => [v.name]) }),
    ...(next_page_token && { 'next-page-token': next_page_token }),
  };
}
const empty = () => new Response(null, { status: 204 });
export async function iceberg(s: Session, req: Request, path: string[], q: URLSearchParams, b: Row) {
  const [version, prefix, route, key, child, table, action] = path;
  const verb = req.method;
  if (version !== 'v1' || !prefix) missing('Unknown Iceberg API');
  const config = prefix === 'config' && path.length === 2;
  const cat = name(config ? q.get('warehouse') : prefix);
  const catalog = await s.get('catalog', cat);
  await s.use(catalog);
  if (config && verb === 'GET')
    return {
      defaults: {},
      overrides: { prefix: cat },
      endpoints: icebergRestEndpointList({
        createTable: true,
        registerTable: true,
        unregisterTable: true,
        multiTableCommit: true,
        credentialVending: !!s.options.credentials,
      }),
    };
  if (route === 'tables' && key === 'rename' && path.length === 4 && verb === 'POST') {
    const e = await s.get('table', identifier(cat, b.source));
    if (!e.internal.iceberg || e.details.data_source_format !== 'ICEBERG') missing('Unknown Iceberg table');
    await s.use(e);
    await s.require(e, 'MANAGE');
    const dest = identifier(cat, b.destination);
    const target = await s.get('schema', dest.split('.').slice(0, 2).join('.'));
    await s.use(target);
    await s.require(target, 'CREATE TABLE');
    e.parent_id = target.id;
    await rename(s, e, dest);
    return empty();
  }
  if (route === 'transactions' && key === 'commit' && path.length === 4 && verb === 'POST') {
    const changes = list(b['table-changes'], 'table-changes');
    if (!changes.length || changes.length > 100) invalid('Expected 1 to 100 table changes');
    const seen = new Set<string>();
    for (const change of changes) {
      const item = object(change);
      const id = identifier(cat, item.identifier);
      if (seen.has(id)) invalid('Duplicate table in transaction');
      seen.add(id);
      await commit(s, cat, id, item);
    }
    return empty();
  }
  if (route !== 'namespaces' || path.length > 7) missing('Unknown Iceberg route');
  if (path.length === 3) {
    if (verb === 'GET') return q.get('parent') ? { namespaces: [] } : page(s, cat, undefined, q);
    if (verb !== 'POST') method();
    const schema = ns(b.namespace);
    const e = await create(s, 'schema', { catalog_name: cat, name: schema, properties: b.properties });
    return { namespace: [schema], properties: e.details.properties ?? {} };
  }
  const schema = name(key);
  const parent = await s.get('schema', cat + '.' + schema);
  await s.use(parent);
  if (path.length === 4) {
    if (verb === 'GET' || verb === 'HEAD')
      return { namespace: [schema], properties: parent.details.properties ?? {} };
    if (verb === 'DELETE') {
      await drop(s, parent, false);
      return empty();
    }
    method();
  }
  if (child === 'properties' && path.length === 5 && verb === 'POST') {
    const props = properties(parent.details.properties ?? {});
    const updates = properties(b.updates ?? {});
    const removed: string[] = [];
    const absent: string[] = [];
    for (const key of list(b.removals ?? [], 'removals')) {
      const k = str(key, 'property');
      if (Object.hasOwn(updates, k)) invalid('Conflicting property update');
      (Object.hasOwn(props, k) ? removed : absent).push(k);
      delete props[k];
    }
    await update(s, parent, { properties: { ...props, ...updates } });
    return { updated: Object.keys(updates), removed, missing: absent };
  }
  if (child === 'register' && path.length === 5 && verb === 'POST') {
    const { e, m } = await register(s, cat, parent, b);
    return response(s, req, e, m);
  }
  if (child !== 'tables') missing('Unknown namespace endpoint');
  if (path.length === 5) {
    if (verb === 'GET') return page(s, cat, schema, q);
    if (verb !== 'POST') method();
    const { e, m } = await createTable(s, parent, b);
    return response(s, req, e, m);
  }
  const full = parent.full_name + '.' + name(table);
  if (verb === 'POST' && path.length === 6) {
    const { e, m } = await commit(s, cat, full, b);
    return response(s, req, e, m);
  }
  const e = await s.get('table', full);
  if (!e.internal.iceberg) missing('Unknown Iceberg table');
  if (verb === 'DELETE' && path.length === 6) {
    if (bool(q.get('purgeRequested') ?? false, 'purgeRequested'))
      unsupported('Use a storage lifecycle policy to purge data');
    if (e.details.data_source_format !== 'ICEBERG') denied();
    await drop(s, e, false);
    return empty();
  }
  await s.require(e, 'SELECT');
  rawAccess(s, e);
  if (verb === 'HEAD' && path.length === 6) return empty();
  if (verb === 'POST' && action === 'unregister') {
    if (e.details.data_source_format !== 'ICEBERG') denied();
    await s.require(e, 'MANAGE');
    const m = await load(s, e);
    await drop(s, e, false);
    return json(tableResponse(m, e.internal.iceberg));
  }
  if (verb !== 'GET' || (action !== undefined && action !== 'credentials')) method();
  return response(s, req, e, await load(s, e), action === 'credentials');
}
