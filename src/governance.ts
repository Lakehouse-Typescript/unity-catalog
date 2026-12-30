import { createHash } from 'node:crypto';
import { conflict, denied, invalid, method, missing } from './errors.js';
import {
  privileges,
  type Condition,
  type Kind,
  type Mask,
  type Policy,
  type Row,
  type Scalar,
  type Column,
  type Privilege,
} from './types.js';
import type { Entity, Session } from './store.js';
import { list, name, object, oneOf, principal, properties, str } from './validate.js';

const permitted: Record<Kind, Privilege[]> = {
  metastore: ['CREATE CATALOG', 'CREATE STORAGE CREDENTIAL', 'CREATE EXTERNAL LOCATION'],
  credential: ['CREATE EXTERNAL LOCATION'],
  external_location: [
    'READ FILES',
    'WRITE FILES',
    'CREATE EXTERNAL TABLE',
    'CREATE EXTERNAL VOLUME',
    'CREATE MANAGED STORAGE',
  ],
  catalog: ['USE CATALOG', 'CREATE SCHEMA'],
  schema: ['USE SCHEMA', 'CREATE TABLE', 'CREATE MODEL', 'CREATE VOLUME', 'CREATE FUNCTION'],
  table: ['SELECT', 'MODIFY'],
  volume: ['READ VOLUME', 'WRITE VOLUME'],
  function: ['EXECUTE'],
  registered_model: ['EXECUTE', 'CREATE MODEL VERSION'],
};
permitted.schema.push(...permitted.table, ...permitted.volume, ...permitted.registered_model);
permitted.catalog.push(...permitted.schema);
function privilege(kind: Kind, value: unknown) {
  const p = oneOf(str(value, 'privilege').replaceAll('_', ' ').toUpperCase(), privileges, 'privilege');
  if (!['ALL PRIVILEGES', 'MANAGE', 'BROWSE', 'READ METADATA'].includes(p) && !permitted[kind].includes(p))
    invalid(`${p} does not apply to ${kind}`);
  return p;
}
async function checkSubject(s: Session, subject: string) {
  if (
    subject.startsWith('role:') &&
    !(await s.sql.query('SELECT role FROM uc_roles WHERE role=?', subject.slice(5))).length
  )
    missing('Unknown role');
}
export async function permissions(s: Session, e: Entity, verb: string, query: URLSearchParams, body: Row) {
  const manage = await s.can(e, 'MANAGE');
  const filter = query.has('principal') ? principal(query.get('principal')) : undefined;
  if (filter && !manage && !s.subjects.has(filter)) denied();
  if (verb === 'PATCH') {
    if (!manage) denied();
    for (const item of list(body.changes, 'changes')) {
      const c = object(item);
      const subject = principal(c.principal);
      await checkSubject(s, subject);
      const add = list(c.add ?? [], 'add').map((p) => privilege(e.kind as Kind, p));
      for (const value of list(c.remove ?? [], 'remove')) {
        const p = privilege(e.kind as Kind, value);
        if (add.includes(p)) invalid('Choose either add or remove for each privilege');
        await s.sql.run(
          'DELETE FROM uc_grants WHERE object_id=? AND principal=? AND privilege=?',
          e.id,
          subject,
          p,
        );
      }
      for (const p of add)
        await s.sql.run(
          'INSERT INTO uc_grants (object_id,principal,privilege) VALUES (?,?,?) ON CONFLICT DO NOTHING',
          e.id,
          subject,
          p,
        );
    }
    await s.audit(e, 'permissions');
  } else if (verb !== 'GET') method();
  const rows = await s.sql.query<{ principal: string; privilege: Privilege }>(
    'SELECT principal,privilege FROM uc_grants WHERE object_id=? ORDER BY principal,privilege',
    e.id,
  );
  const result = new Map<string, Privilege[]>();
  for (const row of rows) {
    if ((filter && row.principal !== filter) || (!manage && !s.subjects.has(row.principal))) continue;
    const values = result.get(row.principal) ?? [];
    values.push(row.privilege);
    result.set(row.principal, values);
  }
  return { privilege_assignments: [...result].map(([principal, privileges]) => ({ principal, privileges })) };
}

export async function roles(s: Session, verb: string, id: string | undefined, body: Row) {
  if (!s.user.admin) denied();
  if (!id && verb === 'GET')
    return {
      roles: (await s.sql.query<{ role: string }>('SELECT role FROM uc_roles ORDER BY role')).map(
        (r) => r.role,
      ),
    };
  const role = name(id ?? body.name);
  const subject = 'role:' + role;
  const root = await s.get('metastore', 'metastore');
  if (verb === 'POST' && !id) {
    if ((await s.sql.query('SELECT role FROM uc_roles WHERE role=?', role)).length)
      conflict('Role already exists');
    await s.sql.run('INSERT INTO uc_roles (role) VALUES (?)', role);
  } else {
    if (!id) method();
    await checkSubject(s, subject);
    if (verb === 'DELETE') {
      await s.sql.run('DELETE FROM uc_grants WHERE principal=?', subject);
      await s.sql.run('DELETE FROM uc_members WHERE member=?', subject);
      await s.sql.run('DELETE FROM uc_roles WHERE role=?', role);
      // Remove references so a new role with this name starts with a clean slate.
      for (const e of await s.find("kind='table' AND internal LIKE '%exempt%'")) {
        if (e.internal.policy?.exempt?.includes(subject)) {
          e.internal.policy.exempt = e.internal.policy.exempt.filter((x) => x !== subject);
          await s.save(e, 'policy');
        }
      }
      await s.audit(root, 'delete ' + subject);
      return {};
    }
    if (!['GET', 'PATCH'].includes(verb)) method();
  }
  if (verb !== 'GET') {
    for (const member of list(body.remove ?? [], 'remove'))
      await s.sql.run('DELETE FROM uc_members WHERE role=? AND member=?', role, principal(member));
    for (const value of list(body.add ?? body.members ?? [], 'members')) {
      const member = principal(value);
      await checkSubject(s, member);
      if (member.startsWith('role:')) {
        const cycle = await s.sql.query(
          `WITH RECURSIVE nodes(member) AS (
          SELECT member FROM uc_members WHERE role=? UNION
          SELECT m.member FROM uc_members m JOIN nodes n ON 'role:'||m.role=n.member
        ) SELECT member FROM nodes WHERE member=?`,
          member.slice(5),
          subject,
        );
        if (member === subject || cycle.length) invalid('Role membership cycle');
      }
      await s.sql.run(
        'INSERT INTO uc_members (role,member) VALUES (?,?) ON CONFLICT DO NOTHING',
        role,
        member,
      );
    }
    await s.audit(root, 'membership ' + subject);
  }
  return {
    name: role,
    members: (
      await s.sql.query<{ member: string }>(
        'SELECT member FROM uc_members WHERE role=? ORDER BY member',
        role,
      )
    ).map((r) => r.member),
  };
}
function scalar(v: unknown): Scalar {
  if (
    v === null ||
    typeof v === 'string' ||
    typeof v === 'boolean' ||
    (typeof v === 'number' && Number.isFinite(v))
  )
    return v;
  return invalid('Expected a scalar value');
}
function keys(obj: Row, allowed: string[]) {
  for (const key of Object.keys(obj)) if (!allowed.includes(key)) invalid(`Unexpected field ${key}`);
}
export function validatePolicy(value: unknown, columns: Column[]): Policy {
  const policy = object(value, 'policy');
  keys(policy, ['filter', 'masks', 'exempt']);
  const names = new Set(columns.map((c) => c.name));
  function column(c: unknown) {
    if (!names.has(str(c, 'column'))) invalid(`Unknown policy column ${c}`);
  }
  let count = 0;
  function check(value: unknown, level: number) {
    if (level > 16 || ++count > 256) invalid('Policy expression is too complex');
    const f = object(value, 'filter');
    if ('all' in f || 'any' in f) {
      const k = 'all' in f ? 'all' : 'any';
      keys(f, [k]);
      const children = list(f[k], k);
      if (!children.length) invalid('Expected filter conditions');
      for (const child of children) check(child, level + 1);
      return;
    }
    column(f.column);
    const op = oneOf(f.op, ['is_null', 'is_not_null', 'in', 'eq', 'ne', 'lt', 'le', 'gt', 'ge'], 'op');
    if (op === 'is_null' || op === 'is_not_null') {
      keys(f, ['column', 'op']);
      return;
    }
    if (op === 'in') {
      keys(f, ['column', 'op', 'values']);
      list(f.values, 'values').forEach(scalar);
      return;
    }
    const key = 'attribute' in f ? 'attribute' : 'principal' in f ? 'principal' : 'value';
    keys(f, ['op', 'column', key]);
    if (key === 'attribute') str(f.attribute, 'attribute');
    else if (key === 'principal') {
      if (f.principal !== true) invalid('Expected principal: true');
    } else scalar(f.value);
  }
  if (policy.filter !== undefined) check(policy.filter, 1);
  const masks = object(policy.masks ?? {}, 'masks');
  for (const [k, value] of Object.entries(masks)) {
    column(k);
    const mask = object(value, 'mask');
    oneOf(mask.type, ['null', 'redact', 'last4', 'sha256'], 'mask type');
    keys(mask, mask.type === 'redact' ? ['type', 'value'] : ['type']);
    if (mask.type === 'redact') scalar(mask.value);
  }
  if (!policy.filter && !Object.keys(masks).length) invalid('Provide a filter or masks');
  list(policy.exempt ?? [], 'exempt').forEach(principal);
  return policy as Policy;
}
function matches(s: Session, f: Condition, row: Row): boolean {
  if ('all' in f) return f.all.every((c) => matches(s, c, row));
  if ('any' in f) return f.any.some((c) => matches(s, c, row));
  if (!Object.hasOwn(row, f.column)) return false;
  const x = row[f.column];
  if (f.op === 'is_null') return x === null;
  if (f.op === 'is_not_null') return x != null;
  if (x == null) return false;
  if (f.op === 'in') return f.values.some((v) => v === x);
  const attrs = s.user.attributes ?? {};
  const y =
    'attribute' in f
      ? Object.hasOwn(attrs, f.attribute)
        ? attrs[f.attribute]
        : undefined
      : 'principal' in f
        ? s.user.id
        : 'value' in f
          ? f.value
          : undefined;
  if (y == null || typeof x !== typeof y) return false;
  if (f.op === 'eq') return x === y;
  if (f.op === 'ne') return x !== y;
  if ((typeof x === 'number' && typeof y === 'number') || (typeof x === 'string' && typeof y === 'string')) {
    switch (f.op) {
      case 'le':
        return x <= y;
      case 'lt':
        return x < y;
      case 'gt':
        return x > y;
      case 'ge':
        return x >= y;
    }
  }
  return false;
}
export function updateColumns(e: Entity, cols: Column[]) {
  if (e.internal.policy) validatePolicy(e.internal.policy, cols);
  if (Object.keys(e.internal.columnTags ?? {}).some((n) => !cols.some((c) => c.name === n)))
    conflict('Update column tags before removing tagged columns');
  e.details.columns = cols;
}
export function activePolicy(s: Session, e: Entity) {
  const p = e.internal.policy;
  return p?.exempt?.some((subject) => s.subjects.has(subject)) ? undefined : p;
}
export function rawAccess(s: Session, e: Entity) {
  if (activePolicy(s, e)) denied('Use governed rows for this table');
}
function maskValue(value: unknown, mask?: Mask) {
  if (!mask || value == null) {
    return value;
  }
  switch (mask.type) {
    case 'null':
      return null;
    case 'redact':
      return mask.value;
    case 'sha256':
      return createHash('sha256').update(String(value)).digest('hex');
    case 'last4':
      return '****' + String(value).slice(-4);
    default:
      denied();
  }
}
export function rowPolicy(s: Session, e: Entity) {
  const { filter, masks } = activePolicy(s, e) ?? {};
  const columns = (e.details.columns as Column[]).map(({ name }) => ({
    name,
    mask: masks && Object.hasOwn(masks, name) ? masks[name] : undefined,
  }));
  return {
    accepts: (input: Row) => !filter || matches(s, filter, input),
    project(input: Row): Row {
      return Object.fromEntries(
        columns.map(({ name, mask }) => {
          const value = Object.hasOwn(input, name) ? input[name] : null;
          return [name, maskValue(value, mask)];
        }),
      );
    },
  };
}
export async function governance(s: Session, e: Entity, route: string, verb: string, body: Row) {
  if (route === 'policies') {
    await s.require(e, 'MANAGE');
    if (verb === 'DELETE') delete e.internal.policy;
    else if (verb === 'PUT') {
      const p = validatePolicy(body, e.details.columns as Column[]);
      for (const subject of p.exempt ?? []) await checkSubject(s, subject);
      e.internal.policy = p;
    } else if (verb !== 'GET') method();
    if (verb !== 'GET') await s.save(e, 'policy');
    return e.internal.policy ?? {};
  }
  if (verb === 'PUT') {
    await s.require(e, 'MANAGE');
    e.internal.tags = properties(body.tags ?? {});
    const columnTags = Object.entries(object(body.column_tags ?? {})).map(([col, tags]) => {
      if (e.kind !== 'table' || !(e.details.columns as Column[]).some((c) => c.name === col))
        invalid('Unknown tag column');
      return [col, properties(tags)];
    });
    e.internal.columnTags = Object.fromEntries(columnTags);
    await s.save(e, 'tags');
  } else if (verb !== 'GET') method();
  if (!(await s.visible(e))) denied();
  return { tags: e.internal.tags ?? {}, column_tags: e.internal.columnTags ?? {} };
}
