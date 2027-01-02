import { configure, endpoint } from './storage-keys.js';
import { isStorageLocationWithin } from 'iceberg-typescript/server';
import { searchKey, searchable } from './database.js';
import { type Session, type Entity, fresh } from './store.js';
import type { Row, Kind, Privilege, Properties } from './types.js';
import {
  columns,
  depth,
  fullName,
  list,
  name,
  object,
  oneOf,
  pageOptions,
  pick,
  principal,
  properties,
  str,
  bool,
} from './validate.js';
import { allowExternal, dependents, exclusive, location, managed, protectExternalRoot } from './locations.js';
import { invalid, conflict, denied, missing, CatalogError } from './errors.js';
import { rawAccess, updateColumns } from './governance.js';
import { applyUpdates } from './iceberg-metadata.js';

const creates: Record<Exclude<Kind, 'metastore'>, Privilege> = {
  catalog: 'CREATE CATALOG',
  schema: 'CREATE SCHEMA',
  table: 'CREATE TABLE',
  volume: 'CREATE VOLUME',
  registered_model: 'CREATE MODEL',
  function: 'CREATE FUNCTION',
  credential: 'CREATE STORAGE CREDENTIAL',
  external_location: 'CREATE EXTERNAL LOCATION',
};
export async function container(s: Session, kind: Kind, full: string) {
  const parentName = full.split('.').slice(0, -1).join('.');
  if (depth(kind) === 3) return s.get('schema', parentName);
  if (kind === 'schema') return s.get('catalog', parentName);
  return s.get('metastore', 'metastore');
}
function metadata(details: Row, body: Row) {
  if (body.comment === null) delete details.comment;
  else if (body.comment !== undefined) {
    if (typeof body.comment !== 'string') invalid('Expected a text comment');
    details.comment = body.comment;
  }
  if (body.properties !== undefined) details.properties = properties(body.properties);
}
async function external(s: Session, e: Entity, body: Row) {
  const cred = await s.get('credential', name(body.credential_name ?? e.details.credential_name));
  await s.require(cred, 'CREATE EXTERNAL LOCATION');
  const url = location(str(body.url ?? e.location, 'url', 255));
  const compatible = !!cred.details.s3_compatible_access_key;
  if (compatible && (!url.startsWith('s3://') || !(body.endpoint ?? e.details.endpoint)))
    invalid('Supply an S3-compatible endpoint and s3:// URL');
  if (cred.details.gcp_service_account_key && !url.startsWith('gs://'))
    invalid('Use gs:// with a Google credential');
  if (!compatible && (body.endpoint !== undefined || body.path_style_access !== undefined))
    invalid('Endpoint settings require S3-compatible storage');
  await protectExternalRoot(s, url, e.id);
  if (
    e.location &&
    (url !== e.location || (e.details.credential_id && cred.id !== e.details.credential_id)) &&
    (await dependents(s, e)).length
  )
    conflict('Location is in use');
  e.location = url;
  e.details.credential_id = cred.id;
  e.details.credential_name = cred.full_name;
  if (body.endpoint !== undefined) e.details.endpoint = endpoint(body.endpoint);
  if (body.path_style_access !== undefined)
    e.details.path_style_access = bool(body.path_style_access, 'path_style_access');
}
function functionDefinition(body: Row) {
  const keys = [
    'data_type',
    'full_data_type',
    'routine_body',
    'routine_definition',
    'parameter_style',
    'sql_data_access',
    'security_type',
    'specific_name',
  ];
  for (const k of keys) str(body[k], k, 1_048_576);
  oneOf(body.routine_body, ['SQL', 'EXTERNAL'], 'routine_body');
  oneOf(body.parameter_style, ['S'], 'parameter_style');
  oneOf(body.sql_data_access, ['CONTAINS_SQL', 'READS_SQL_DATA', 'NO_SQL'], 'sql_data_access');
  oneOf(body.security_type, ['DEFINER'], 'security_type');
  for (const k of ['is_deterministic', 'is_null_call'])
    if (typeof body[k] !== 'boolean') invalid('Expected ' + k);
  for (const k of ['input_params', 'return_params']) {
    if (k === 'return_params' && body[k] === undefined) continue;
    const params = object(body[k], k);
    const items = list(params.parameters ?? [], k);
    columns(items);
    for (const [i, param] of items.entries()) {
      const p = object(param);
      for (const key of ['type_text', 'type_json', 'type_name']) str(p[key], key, 1_048_576);
      if (p.position !== i) invalid('Expected parameter position');
    }
  }
  return pick(body, [
    ...keys,
    'input_params',
    'return_params',
    'routine_dependencies',
    'external_language',
    'is_deterministic',
    'is_null_call',
  ]);
}
async function storage(s: Session, e: Entity, parent: Entity, b: Row, draft?: Entity) {
  const table = e.kind === 'table';
  if (table) {
    const type = oneOf(
      b.table_type,
      ['MANAGED', 'EXTERNAL', 'VIEW', 'METRIC_VIEW', 'STREAMING_TABLE', 'MATERIALIZED_VIEW'],
      'table_type',
    );
    e.details.table_type = type;
    e.details.columns = columns(b.columns);
    if (type !== 'EXTERNAL' && type !== 'MANAGED') {
      e.details.view_definition = str(b.view_definition, 'view_definition', 1_048_576);
      if (b.view_dependencies !== undefined) e.details.view_dependencies = object(b.view_dependencies);
      if (b.storage_location || b.metadata_location) invalid('Views use view_definition');
      return;
    }
    e.details.data_source_format = oneOf(
      b.data_source_format,
      ['DELTA', 'ICEBERG', 'CSV', 'JSON', 'AVRO', 'PARQUET', 'ORC', 'TEXT'],
      'data_source_format',
    );
    if (b.metadata_location !== undefined) {
      if (b.data_source_format !== 'ICEBERG') invalid('metadata_location requires ICEBERG');
      e.internal.iceberg = location(b.metadata_location);
    }
  } else e.details.volume_type = oneOf(b.volume_type, ['MANAGED', 'EXTERNAL'], 'volume_type');
  if ((table ? b.table_type : b.volume_type) === 'EXTERNAL') {
    e.location = location(b.storage_location);
    await allowExternal(s, e.location, table ? 'CREATE EXTERNAL TABLE' : 'CREATE EXTERNAL VOLUME');
    if (/\/__unitystorage(\/|$)/i.test(e.location)) invalid('Reserved managed storage path');
  } else if (b.storage_location !== undefined) {
    const stage = draft ?? (table ? await s.lookup('staging', e.full_name) : undefined);
    if (!stage || stage.location !== location(b.storage_location))
      invalid('Use the staging location for this managed table');
    if (stage.owner !== s.user.id) denied();
    e.id = stage.id;
    e.location = stage.location;
    await s.remove(stage);
  } else {
    e.location = await managed(s, parent, table ? 'tables' : 'volumes', e.id);
  }
  if (e.internal.iceberg && !isStorageLocationWithin(e.location!, e.internal.iceberg))
    invalid('Metadata must be within the table');
  await exclusive(s, e.location!);
}
async function clearDrafts(s: Session, parentId: string, full: string) {
  await s.sql.run(
    "DELETE FROM uc_objects WHERE kind='iceberg_draft' AND parent_id=? AND substr(full_name,1,length(?)+1)=?||':'",
    parentId,
    full,
    full,
  );
}

export async function create(s: Session, kind: Exclude<Kind, 'metastore'>, body: Row, draft?: Entity) {
  const b = kind === 'function' && body.function_info !== undefined ? object(body.function_info) : body;
  const full = fullName(b, kind);
  const parent = await container(s, kind, full);
  await s.use(parent);
  await s.require(parent, creates[kind]);
  if (await s.lookup(kind, full)) conflict(`${full} already exists`);
  if (
    kind === 'table' &&
    (draft || b.table_type !== 'MANAGED' || b.storage_location === undefined) &&
    (await s.lookup('staging', full))
  )
    conflict('Use the reserved staging location');
  const e = fresh(kind, full, parent, s.user.id);
  metadata(e.details, b);
  switch (kind) {
    case 'catalog':
    case 'schema':
      if (b.storage_root !== undefined) {
        const root = location(b.storage_root);
        await allowExternal(s, root, 'CREATE MANAGED STORAGE');
        e.details.storage_root = root;
        e.location = location(`${root}/__unitystorage/${kind}s/${e.id}`);
        await exclusive(s, e.location);
      }
      break;
    case 'table':
    case 'volume':
      await storage(s, e, parent, b, draft);
      if (kind === 'table') await clearDrafts(s, parent.id, full);
      break;
    case 'registered_model':
      e.location = await managed(s, parent, 'models', e.id);
      await exclusive(s, e.location);
      break;
    case 'function':
      Object.assign(e.details, functionDefinition(b));
      break;
    case 'credential':
      configure(s, e, b);
      break;
    case 'external_location':
      await external(s, e, b);
      break;
  }
  await s.insert(e);
  return e;
}
export async function getStagingTable(s: Session, name: string) {
  const e = await s.lookup('staging', name);
  if (!e) missing('Unknown staging table');
  await s.use(e);
  await s.require(e, 'MANAGE');
  return e;
}

export async function dropStagingTable(s: Session, id: string) {
  const e = await s.byId(id);
  if (e.kind !== 'staging') missing('Unknown staging table');
  await s.require(e, 'MANAGE');
  await s.remove(e);
}

export async function stage(s: Session, b: Row, iceberg = false) {
  const full = fullName(b, 'table');
  const parent = await container(s, 'table', full);
  await s.use(parent);
  await s.require(parent, 'CREATE TABLE');
  if (await s.lookup('table', full)) conflict('Table already exists');
  if (iceberg && (await s.lookup('staging', full))) conflict('Use the reserved staging location');
  await s.sql.run("DELETE FROM uc_objects WHERE kind='iceberg_draft' AND created_at<=?", s.draftCutoff);
  const e = fresh(iceberg ? 'iceberg_draft' : 'staging', full, parent, s.user.id);
  // A draft reserves its storage directory. The table name is claimed at commit.
  if (iceberg) e.full_name = draftName(full, e.id);
  e.location = await managed(s, parent, 'tables', e.id);
  await exclusive(s, e.location);
  await s.insert(e);
  return e;
}
export function draftName(full: string, id: string) {
  return full + ':' + id;
}
async function renameChildren(s: Session, e: Entity) {
  for (const child of await s.find('parent_id=?', e.id)) {
    child.full_name = e.full_name + '.' + child.full_name.split('.').at(-1);
    await s.save(child, 'rename');
    if (child.kind === 'schema') await renameChildren(s, child);
  }
}
export async function rename(s: Session, e: Entity, target: string) {
  if (target === e.full_name) return;
  if (await s.lookup(e.kind, target)) conflict('Destination already exists');
  if (e.kind === 'table' && (await s.lookup('staging', target))) conflict('Destination is reserved');
  if (e.kind === 'table') await clearDrafts(s, e.parent_id!, target);
  e.full_name = target;
  await s.save(e, 'rename');
  if (e.kind === 'catalog' || e.kind === 'schema') await renameChildren(s, e);
  if (e.kind === 'credential') {
    for (const ext of await dependents(s, e)) {
      ext.details.credential_name = target;
      await s.save(ext);
    }
  }
}
function tablePatch(e: Entity, body: Row) {
  const patch = { ...body };
  if (patch.properties !== undefined && !Object.keys(object(patch.properties, 'properties')).length)
    delete patch.properties;
  if (patch.columns !== undefined && !list(patch.columns, 'columns').length) delete patch.columns;
  if (e.location && (patch.view_definition !== undefined || patch.view_dependencies !== undefined))
    throw new CatalogError(400, 'FAILED_PRECONDITION', 'View fields require a view');
  if (
    e.details.data_source_format === 'DELTA' &&
    (patch.properties !== undefined || patch.columns !== undefined || patch.comment !== undefined)
  )
    throw new CatalogError(400, 'FAILED_PRECONDITION', 'Change Delta metadata through a coordinated commit');
  return patch;
}

export async function update(s: Session, e: Entity, body: Row) {
  await s.use(e);
  await s.require(e, 'MANAGE');
  const b = e.kind === 'table' ? tablePatch(e, body) : body;
  if (!Object.keys(b).length) return e;
  let icebergProperties: Properties | undefined;
  if (e.kind === 'table') {
    if (b.columns !== undefined) {
      if (e.internal.iceberg) invalid('Update Iceberg columns through a metadata commit');
      updateColumns(e, columns(b.columns));
    }
    if (b.view_definition !== undefined) {
      e.details.view_definition = str(b.view_definition, 'view_definition', 1_048_576);
      delete e.details.view_dependencies;
    }
    if (b.view_dependencies !== undefined) e.details.view_dependencies = object(b.view_dependencies);
    if (b.properties !== undefined && e.internal.iceberg) {
      await s.require(e, 'SELECT');
      await s.require(e, 'MODIFY');
      rawAccess(s, e);
      icebergProperties = properties(b.properties);
    }
  }
  metadata(e.details, icebergProperties ? { comment: b.comment } : b);
  if (b.owner !== undefined) {
    if (!s.user.admin) denied('Administrator required for ownership transfer');
    const owner = principal(b.owner);
    if (/^(group|role):/.test(owner)) invalid('Choose an individual owner');
    e.owner = owner;
  }
  if (e.kind === 'credential' && (b.aws_iam_role || b.s3_compatible_access_key || b.gcp_service_account_key))
    configure(s, e, b);
  if (
    e.kind === 'external_location' &&
    (b.url !== undefined ||
      b.credential_name !== undefined ||
      b.endpoint !== undefined ||
      b.path_style_access !== undefined)
  )
    await external(s, e, b);
  const target =
    b.new_name !== undefined
      ? [...e.full_name.split('.').slice(0, -1), name(b.new_name)].join('.')
      : e.full_name;
  if (target !== e.full_name) await rename(s, e, target);
  else if (!icebergProperties) await s.save(e);
  if (icebergProperties)
    await applyUpdates(s, e, [], [{ action: 'set-properties', updates: icebergProperties }]);
  return e;
}
export async function drop(s: Session, e: Entity, force: boolean) {
  await s.use(e);
  await s.require(e, 'MANAGE');
  if (!force) {
    if (
      (
        await s.sql.query(
          "SELECT id FROM uc_objects WHERE parent_id=? AND kind<>'iceberg_draft' LIMIT 1",
          e.id,
        )
      ).length
    )
      conflict('Resource contains children');
    if (
      e.kind === 'registered_model' &&
      (await s.sql.query('SELECT version FROM uc_versions WHERE model_id=? LIMIT 1', e.id)).length
    )
      conflict('Model contains versions');
  }
  const references = await dependents(s, e);
  if (references.length) {
    if (!force || e.kind !== 'credential') conflict('Storage configuration is in use');
    for (const ext of references) {
      delete ext.details.credential_name;
      delete ext.details.credential_id;
      await s.save(ext, 'detach');
    }
  }
  await s.remove(e);
}
export async function listing(
  s: Session,
  kind: Exclude<Kind, 'metastore'>,
  q: URLSearchParams,
  iceberg = false,
) {
  const cat = q.get('catalog_name');
  const schema = q.get('schema_name');
  const browse = bool(q.get('include_browse') ?? false, 'include_browse');
  const model = kind === 'registered_model';
  let parent: Entity | undefined;
  if (depth(kind) >= 2 && (!model || cat || schema)) {
    const catalog = name(cat);
    parent =
      depth(kind) === 3 && (!model || schema)
        ? await s.get('schema', catalog + '.' + name(schema))
        : await s.get('catalog', catalog);
    if (!browse) await s.use(parent);
  }
  const { limit, after, token } = pageOptions(q, JSON.stringify([kind, parent?.id, browse, iceberg]));
  const result: Row[] = [];
  let cursor = after;
  let last = '';
  const byCatalog = model && parent?.kind === 'catalog';
  while (true) {
    const rows = await s.find(
      'kind=? AND full_name>?' +
        (parent
          ? byCatalog
            ? ' AND parent_id IN (SELECT id FROM uc_objects WHERE parent_id=?)'
            : ' AND parent_id=?'
          : '') +
        ' ORDER BY full_name LIMIT ?',
      kind,
      cursor,
      ...(parent ? [parent.id] : []),
      Math.max(50, limit + 1),
    );
    for (const e of rows) {
      cursor = e.full_name;
      if (iceberg && kind === 'table' && (!e.internal.iceberg || !(await s.can(e, 'SELECT')))) continue;
      const value = await s.view(e, browse);
      if (!value) continue;
      if (result.length === limit) return { values: result, next_page_token: token(last) };
      last = cursor;
      result.push(value);
    }
    if (rows.length < Math.max(50, limit + 1)) break;
  }
  return { values: result };
}
export async function exists(s: Session, full: string) {
  try {
    const e = await s.get('table', full);
    return { table_exists: await s.visible(e) };
  } catch (error) {
    if (error instanceof CatalogError && error.status === 404) return { table_exists: false };
    throw error;
  }
}
export async function search(s: Session, q: URLSearchParams) {
  const term = q.get('q')?.toLowerCase() ?? '';
  const tag = q.get('tag');
  const value = q.get('value');
  const { limit, after, token } = pageOptions(q, JSON.stringify(['search', term, tag, value]));
  const results: Row[] = [];
  let cursor = after;
  let last = '';
  while (true) {
    // A sparse search can visit the entire catalog. Only cache parents needed for visibility.
    const rows = await s.scan(`${searchable} AND ${searchKey}>? ORDER BY ${searchKey} LIMIT 100`, cursor);
    for (const e of rows) {
      cursor = e.full_name + ':' + e.kind;
      if (
        !e.full_name.includes(term) &&
        !String(e.details.comment ?? '')
          .toLowerCase()
          .includes(term)
      )
        continue;
      if (
        tag &&
        ![e.internal.tags, ...Object.values(e.internal.columnTags ?? {})].some(
          (t) => t && Object.hasOwn(t, tag) && (!value || t[tag] === value),
        )
      )
        continue;
      const item = await s.view(e, true);
      if (!item) continue;
      if (results.length === limit) return { results, next_page_token: token(last) };
      results.push({ kind: e.kind, ...item });
      last = cursor;
    }
    if (rows.length < 100) return { results };
  }
}
