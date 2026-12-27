import { createHash } from 'node:crypto';
import { scopeFor, vend } from './credentials.js';
import { delta } from './delta.js';
import { CatalogError, denied, invalid, method, missing, unsupported } from './errors.js';
import { governance, permissions, project, roles } from './governance.js';
import { iceberg } from './iceberg.js';
import { ingest, lineage } from './lineage.js';
import { addVersion, mlflow, versions } from './models.js';
import { create, drop, exists, listing, search, stage, update } from './resources.js';
import { describe, type Session } from './store.js';
import { collections, type Collection, type Row, type TableInfo } from './types.js';
import { bool, fullName, int, list, object, oneOf, pageCursor, qualified } from './validate.js';

async function rows(s: Session, full: string, q: URLSearchParams, signal: AbortSignal) {
  const e = await s.get('table', full);
  await s.use(e);
  await s.require(e, 'SELECT');
  const read = s.options.readRows;
  if (!read) unsupported('Configure a trusted row reader');
  const limit = int(q.get('limit') ?? 1000, 'limit', 1, 10000);
  const paginate = bool(q.get('include_page_token') ?? true, 'include_page_token');
  const scope = createHash('sha256')
    .update(
      JSON.stringify([
        e.id,
        e.updated_at,
        s.user.id,
        [...s.subjects].sort(),
        Object.entries(s.user.attributes ?? {}).sort(([a], [b]) => a.localeCompare(b)),
      ]),
    )
    .digest('base64url');
  const { after, token } = pageCursor(q, scope);
  const [position, expected, extra] = after.split(':');
  if (after && (expected === undefined || extra !== undefined)) invalid('Invalid row cursor');
  const offset = after ? int(position, 'row cursor', 1) : 0;
  await s.audit(e, 'read.rows');
  return async () => {
    let snapshot = '';
    const changed = () => {
      throw new CatalogError(409, 'STALE_PAGE_TOKEN', 'Source changed. Restart the row scan.');
    };
    const result: Row[] = [];
    let matched = 0;
    const source = await read(structuredClone(describe(e)) as unknown as TableInfo, signal, {
      setSnapshot(revision) {
        snapshot = createHash('sha256').update(revision).digest('base64url');
        if (after && snapshot !== expected) changed();
      },
    });
    // The cursor counts permitted rows, keeping filtered rows out of page boundaries.
    for await (const input of source) {
      signal.throwIfAborted();
      const row = project(s, e, object(input, 'row'));
      if (!row || matched++ < offset) continue;
      if (after && snapshot !== expected) changed();
      if (result.length === limit)
        return { rows: result, next_page_token: token(offset + limit + ':' + snapshot) };
      result.push(row);
      if (!paginate && result.length === limit) break;
    }
    if (after && (snapshot !== expected || matched < offset)) changed();
    return { rows: result };
  };
}
export async function route(
  s: Session,
  req: Request,
  path: string[],
  q: URLSearchParams,
  b: Row,
): Promise<unknown> {
  const verb = req.method;
  if (path[0] !== 'api') missing('Unknown API');
  if (path[1] === '2.0' && path[2] === 'mlflow') return mlflow(s, path.slice(3), verb, q, b);
  if (path.join('/') === 'api/v1/lineage' && verb === 'POST') return ingest(s, b);
  if (path.join('/') === 'api/v1/lineage/batch' && verb === 'POST') {
    for (const event of list(b.events, 'events')) await ingest(s, event);
    return new Response(null, { status: 204 });
  }
  if (path[1] !== '2.1' || path[2] !== 'unity-catalog') missing('Unknown API');
  const parts = path.slice(3);
  const [root, id, action] = parts;
  if (!root) missing('Expected a resource');
  if (root === 'iceberg-rest') return iceberg(s, req, parts.slice(1), q, b);
  if (parts.join('/') === 'delta/preview/commits') return delta(s, verb, { ...Object.fromEntries(q), ...b });
  if (root === 'roles' && parts.length <= 2) return roles(s, verb, id, b);
  if ((root === 'permissions' || root === 'tags') && id && action && parts.length === 3) {
    const kind = oneOf(id, [...Object.values(collections), 'metastore'] as const, 'securable type');
    const e = await s.get(kind, action);
    if (root === 'permissions') return permissions(s, e, verb, q, b);
    return governance(s, e, root, verb, b);
  }
  if (root === 'policies' && id && parts.length === 2)
    return governance(s, await s.get('table', id), root, verb, b);
  if (parts.length === 1) {
    if (root === 'metastore_summary' && verb === 'GET')
      return { metastore_id: (await s.get('metastore', 'metastore')).id };
    if (root === 'search' && verb === 'GET') return search(s, q);
    if (root === 'lineage' && verb === 'GET') return lineage(s, q);
    if (root === 'audit' && verb === 'GET') {
      if (!s.user.admin) denied();
      const max = int(q.get('max_results') ?? 100, 'max_results', 1, 1000);
      const target = q.get('target');
      const events = await s.sql.query<Row>(
        'SELECT * FROM uc_audit' + (target ? ' WHERE target=?' : '') + ' ORDER BY ts DESC,id DESC LIMIT ?',
        ...(target ? [target] : []),
        max,
      );
      return { events: events.map((row) => ({ ...row, ts: Number(row.ts) })) };
    }
    if (root === 'staging-tables' && verb === 'POST') return describe(await stage(s, b));
    if (root === 'staging-tables' && verb === 'GET') {
      const e = await s.lookup('staging', qualified(q.get('full_name'), 'table'));
      if (!e) missing('Unknown staging table');
      await s.use(e);
      await s.require(e, 'MANAGE');
      return describe(e);
    }
    if (/^temporary-(table|volume|model-version|path)-credentials$/.test(root) && verb === 'POST') {
      const scope = await scopeFor(s, root, b);
      return () => vend(s.options.credentials, scope);
    }
  }
  if (root === 'staging-tables' && id && parts.length === 2 && verb === 'DELETE') {
    const e = await s.byId(id);
    if (e.kind !== 'staging') missing('Unknown staging table');
    await s.require(e, 'MANAGE');
    await s.remove(e);
    return {};
  }
  if (!Object.hasOwn(collections, root)) missing('Unknown route');
  const kind = collections[root as Collection];
  if (!id) {
    if (verb === 'POST') return describe(await create(s, kind, b));
    if (verb !== 'GET') method();
    const { values, next_page_token } = await listing(s, kind, q);
    return { [root === 'models' ? 'registered_models' : root.replaceAll('-', '_')]: values, next_page_token };
  }
  if (root === 'models' && id === 'versions' && parts.length === 2 && verb === 'POST') {
    const model = await s.get('registered_model', fullName({ ...b, name: b.model_name }, 'registered_model'));
    return addVersion(s, model, b);
  }
  if (root === 'tables' && parts.length === 3 && verb === 'GET') {
    if (action === 'exists') return exists(s, id);
    if (action === 'rows') return rows(s, id, q, req.signal);
  }
  const e = await s.get(kind, id);
  if (root === 'models' && action === 'versions') return versions(s, e, verb, parts.slice(3), b);
  if (parts.length !== 2) missing('Unknown resource endpoint');
  if (verb === 'PATCH') return describe(await update(s, e, b));
  if (verb === 'DELETE') {
    await drop(s, e, bool(q.get('force') ?? false, 'force'));
    return {};
  }
  if (verb !== 'GET') method();
  return (await s.view(e, bool(q.get('include_browse') ?? false, 'include_browse'))) ?? denied();
}
