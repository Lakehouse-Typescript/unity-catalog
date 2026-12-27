import { randomUUID } from 'node:crypto';
import type { Entity, Session } from './store.js';
import { create, drop, listing, update } from './resources.js';
import { conflict, denied, invalid, method, missing, unsupported } from './errors.js';
import { int, list, object, oneOf, pageCursor, qualified, str } from './validate.js';
import type { ModelVersion, Properties, Row } from './types.js';

interface Version extends ModelVersion {
  tags?: Properties;
  current_stage?: string;
}
function names(model: Entity) {
  const [catalog_name, schema_name, model_name] = model.full_name.split('.') as [string, string, string];
  return { catalog_name, schema_name, model_name };
}
function decode(model: Entity, row: { data: string }): Version {
  return { ...JSON.parse(row.data), ...names(model) };
}
export async function getVersion(s: Session, model: Entity, n: number) {
  const [row] = await s.sql.query<{ data: string }>(
    'SELECT data FROM uc_versions WHERE model_id=? AND version=?',
    model.id,
    n,
  );
  if (!row) missing('Unknown model version');
  return decode(model, row);
}
async function saveVersion(s: Session, model: Entity, v: Version) {
  v.updated_at = Date.now();
  v.updated_by = s.user.id;
  await s.sql.run(
    `INSERT INTO uc_versions(model_id,version,data) VALUES (?,?,?)
    ON CONFLICT(model_id,version) DO UPDATE SET data=excluded.data`,
    model.id,
    v.version,
    JSON.stringify(v),
  );
  await s.save(model, 'version.' + v.version);
}
function comment(value: unknown) {
  if (typeof value !== 'string') invalid('Expected a description');
  return value;
}
function tags(value: unknown): Properties {
  return Object.fromEntries(
    list(value ?? [], 'tags').map((t) => {
      const r = object(t);
      return [str(r.key, 'tag key'), comment(r.value)];
    }),
  );
}
export async function addVersion(s: Session, model: Entity, b: Row, ready = false) {
  await s.use(model);
  await s.require(model, 'CREATE MODEL VERSION');
  const now = Date.now();
  const version = (model.internal.version ?? 0) + 1;
  const v: Version = {
    ...names(model),
    id: randomUUID(),
    version,
    source: str(b.source, 'source'),
    status: ready ? 'READY' : 'PENDING_REGISTRATION',
    storage_location: model.location + '/versions/' + version,
    created_by: s.user.id,
    created_at: now,
    updated_at: now,
    updated_by: s.user.id,
    ...(b.comment !== undefined && { comment: comment(b.comment) }),
    ...(b.run_id !== undefined && { run_id: str(b.run_id, 'run_id') }),
    ...(ready && { tags: tags(b.tags) }),
  };
  model.internal.version = version;
  await saveVersion(s, model, v);
  return v;
}
async function allVersions(s: Session, model: Entity) {
  const rows = await s.sql.query<{ data: string }>(
    'SELECT data FROM uc_versions WHERE model_id=? ORDER BY version DESC',
    model.id,
  );
  return rows.map((r) => decode(model, r));
}
export async function versions(s: Session, model: Entity, verb: string, path: string[], b: Row) {
  if (!(await s.visible(model))) denied();
  if (!path.length && verb === 'GET') return { model_versions: await allVersions(s, model) };
  if (path.length > 2 || (path.length === 2 && (path[1] !== 'finalize' || verb !== 'PATCH')))
    missing('Unknown model route');
  const n = int(path[0], 'version', 1);
  const v = await getVersion(s, model, n);
  if (verb === 'GET') return v;
  if (
    !(await s.can(model, 'MANAGE')) &&
    (v.created_by !== s.user.id || !(await s.can(model, 'CREATE MODEL VERSION')))
  )
    denied();
  if (verb === 'DELETE') {
    await s.sql.run('DELETE FROM uc_versions WHERE model_id=? AND version=?', model.id, n);
    for (const [k, x] of Object.entries(model.internal.aliases ?? {}))
      if (x === n) delete model.internal.aliases![k];
    await s.save(model, 'delete.version.' + n);
    return {};
  }
  if (verb !== 'PATCH') method();
  if (path[1] === 'finalize') {
    if (qualified(b.full_name, 'registered_model') !== model.full_name || int(b.version, 'version') !== n)
      invalid('Model version mismatch');
    v.status = 'READY';
  } else if (b.comment !== undefined) v.comment = comment(b.comment);
  await saveVersion(s, model, v);
  return v;
}

function pairs(t: Properties = {}) {
  return Object.entries(t).map(([key, value]) => ({ key, value }));
}
function mlVersion(v: Version) {
  const name = [v.catalog_name, v.schema_name, v.model_name].join('.');
  return {
    name,
    version: String(v.version),
    creation_timestamp: v.created_at,
    last_updated_timestamp: v.updated_at,
    user_id: v.created_by,
    description: v.comment,
    source: v.source,
    run_id: v.run_id,
    status: v.status,
    current_stage: v.current_stage ?? 'None',
    tags: pairs(v.tags),
  };
}
function mlModel(e: Entity) {
  return {
    name: e.full_name,
    creation_timestamp: e.created_at,
    last_updated_timestamp: e.updated_at,
    description: e.details.comment,
    tags: pairs(e.internal.tags),
    aliases: Object.entries(e.internal.aliases ?? {}).map(([alias, v]) => ({ alias, version: String(v) })),
  };
}
function changeTag(prior: Properties | undefined, action: string, b: Row) {
  const key = str(b.key, 'key');
  const result = { ...prior };
  if (action === 'set-tag')
    Object.defineProperty(result, key, {
      value: comment(b.value),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  else delete result[key];
  return result;
}
async function searchVersions(s: Session, model: Entity, q: URLSearchParams) {
  const limit = int(q.get('max_results') ?? 1000, 'max_results', 1, 200_000);
  const order = q.getAll('order_by').map((field) => field.trim().replace(/\s+/g, ' ').toLowerCase());
  for (const field of order) {
    if (!/^(name|version)( asc| desc)?$/.test(field)) unsupported('Order model versions by name or version');
  }
  const versionOrder = order.find((field) => field.startsWith('version'));
  const ascending = versionOrder !== undefined && !versionOrder.endsWith(' desc');
  const { after, token } = pageCursor(q, JSON.stringify(['model-versions', model.id, order]));
  const rows = await s.sql.query<{ data: string }>(
    'SELECT data FROM uc_versions WHERE model_id=?' +
      (after ? (ascending ? ' AND version>?' : ' AND version<?') : '') +
      (ascending ? ' ORDER BY version ASC' : ' ORDER BY version DESC') +
      ' LIMIT ?',
    model.id,
    ...(after ? [int(after, 'version cursor', 1)] : []),
    limit + 1,
  );
  const model_versions = rows.slice(0, limit).map((row) => mlVersion(decode(model, row)));
  return {
    model_versions,
    ...(rows.length > limit && { next_page_token: token(model_versions.at(-1)!.version) }),
  };
}

export async function mlflow(s: Session, path: string[], verb: string, q: URLSearchParams, body: Row) {
  const [group, action] = path;
  if (path.length !== 2 || !['registered-models', 'model-versions'].includes(group!))
    missing('Unknown MLflow route');
  const models = group === 'registered-models';
  const b: Row = { ...Object.fromEntries(q), ...body };
  if (action === 'search' && verb === 'GET') {
    if (models) {
      if (b.filter) unsupported('Use Unity search for filtered discovery');
      const page = await listing(s, 'registered_model', q);
      const result = [];
      for (const row of page.values) result.push(mlModel(await s.byId(String(row.id))));
      return { registered_models: result, next_page_token: page.next_page_token };
    }
    const match = /^name\s*=\s*['"]([^'"]+)['"]$/i.exec(str(b.filter, 'name filter'));
    if (!match) invalid('Use a name equality filter');
    const model = await s.get('registered_model', match[1]!);
    if (!(await s.visible(model))) denied();
    return searchVersions(s, model, q);
  }
  const full = qualified(b.name, 'registered_model');
  if (action === 'create' && models && verb === 'POST') {
    const [catalog_name, schema_name, name] = full.split('.');
    const e = await create(s, 'registered_model', {
      catalog_name,
      schema_name,
      name,
      comment: b.description,
    });
    if (b.tags) {
      e.internal.tags = tags(b.tags);
      await s.save(e, 'tags');
    }
    return { registered_model: mlModel(e) };
  }
  const e = await s.get('registered_model', full);
  if (!(await s.visible(e))) denied();
  if (action === 'alias' && models) {
    const alias = str(b.alias, 'alias', 255);
    if (!/^[\w-]+$/.test(alias) || ['__proto__', 'constructor', 'prototype'].includes(alias))
      invalid('Invalid alias');
    const aliases = (e.internal.aliases ??= {});
    if (verb === 'GET') {
      if (!Object.hasOwn(aliases, alias)) missing('Unknown model alias');
      return { model_version: mlVersion(await getVersion(s, e, aliases[alias]!)) };
    }
    await s.require(e, 'MANAGE');
    if (verb === 'POST') {
      const version = await getVersion(s, e, int(b.version, 'version', 1));
      if (version.status !== 'READY') conflict('Finalize this model version first');
      aliases[alias] = version.version;
    } else if (verb === 'DELETE') delete aliases[alias];
    else method();
    await s.save(e, 'alias');
    return {};
  }
  const tagChange =
    (action === 'set-tag' && verb === 'POST') || (action === 'delete-tag' && verb === 'DELETE');
  if (models) {
    if (action === 'get' && verb === 'GET') return { registered_model: mlModel(e) };
    if (action === 'get-latest-versions' && verb === 'POST') {
      const seen = new Set<string>();
      const stages = b.stages
        ? list(b.stages, 'stages').map((stage) => str(stage, 'stage').toLowerCase())
        : undefined;
      const latest = (await allVersions(s, e)).map(mlVersion).filter((v) => {
        if (
          v.status !== 'READY' ||
          (stages?.length && !stages.includes(v.current_stage.toLowerCase())) ||
          seen.has(v.current_stage)
        )
          return false;
        seen.add(v.current_stage);
        return true;
      });
      return { model_versions: latest };
    }
    if (action === 'delete' && verb === 'DELETE') {
      await drop(s, e, true);
      return {};
    }
    if (tagChange) {
      await s.require(e, 'MANAGE');
      e.internal.tags = changeTag(e.internal.tags, action, b);
      await s.save(e, 'tags');
      return {};
    }
    if (action === 'update' && verb === 'PATCH') await update(s, e, { comment: b.description });
    else if (action === 'rename' && verb === 'POST') {
      const to = qualified(b.new_name, 'registered_model');
      if (to.split('.').slice(0, 2).join('.') !== full.split('.').slice(0, 2).join('.'))
        invalid('Use the same schema');
      await update(s, e, { new_name: to.split('.').at(-1) });
    } else missing('Unknown registry operation');
    return { registered_model: mlModel(e) };
  }
  if (action === 'create' && verb === 'POST')
    return { model_version: mlVersion(await addVersion(s, e, { ...b, comment: b.description }, true)) };
  const v = await getVersion(s, e, int(b.version, 'version', 1));
  if (action === 'get' && verb === 'GET') return { model_version: mlVersion(v) };
  if (action === 'get-download-uri' && verb === 'GET') {
    await s.require(e, 'EXECUTE');
    return { artifact_uri: v.source };
  }
  if (action === 'delete' && verb === 'DELETE') return versions(s, e, verb, [String(v.version)], {});
  await s.require(e, 'MANAGE');
  if (tagChange) v.tags = changeTag(v.tags, action!, b);
  else if (action === 'update' && verb === 'PATCH') v.comment = comment(b.description);
  else if (action === 'transition-stage' && verb === 'POST') {
    v.current_stage = oneOf(b.stage, ['None', 'Staging', 'Production', 'Archived'], 'stage');
    if (b.archive_existing_versions === true) {
      for (const other of await allVersions(s, e))
        if (other.version !== v.version && other.current_stage === v.current_stage) {
          other.current_stage = 'Archived';
          await saveVersion(s, e, other);
        }
    }
  } else missing('Unknown version operation');
  await saveVersion(s, e, v);
  return tagChange ? {} : { model_version: mlVersion(v) };
}
