import { randomUUID } from 'node:crypto';
import type { SQL, Value } from './database.js';
import type {
  Kind,
  Row,
  Principal,
  Policy,
  Properties,
  Privilege,
  History,
  CatalogOptions,
} from './types.js';
import { conflict, denied, missing, invalid } from './errors.js';
import { principal, qualified } from './validate.js';
import { recordChange } from './lineage.js';
import { indexLocation } from './locations.js';

export type ObjectKind = Kind | 'staging' | 'iceberg_draft';
export interface Internal {
  encrypted?: string;
  policy?: Policy;
  tags?: Properties;
  columnTags?: Record<string, Properties>;
  version?: number;
  aliases?: Record<string, number>;
  iceberg?: string;
  revision?: number;
  deltaVersion?: number;
  backfilled?: number;
  converted?: number;
}
export interface Entity extends History {
  id: string;
  kind: ObjectKind;
  full_name: string;
  parent_id: string | null;
  owner: string;
  details: Row;
  internal: Internal;
  location: string | null;
}
interface Stored extends Omit<Entity, 'details' | 'internal'> {
  details: string;
  internal: string;
}
const idKey: Partial<Record<ObjectKind, string>> = {
  schema: 'schema_id',
  table: 'table_id',
  volume: 'volume_id',
  function: 'function_id',
  metastore: 'metastore_id',
};
export function describe(e: Entity): Row {
  const parts = e.full_name.split('.');
  return {
    ...e.details,
    name: parts.at(-1),
    full_name: e.full_name,
    ...(parts.length > 1 && { catalog_name: parts[0] }),
    ...(parts.length === 3 && { schema_name: parts[1] }),
    [idKey[e.kind] ?? 'id']: e.id,
    owner: e.owner,
    created_at: e.created_at,
    created_by: e.created_by,
    updated_at: e.updated_at,
    updated_by: e.updated_by,
    ...(e.location && {
      [e.kind === 'external_location'
        ? 'url'
        : e.kind === 'staging'
          ? 'staging_location'
          : 'storage_location']: e.location,
    }),
    ...(e.internal.iceberg && { metadata_location: e.internal.iceberg }),
    ...(e.internal.tags && { tags: e.internal.tags }),
    ...(e.internal.columnTags && { column_tags: e.internal.columnTags }),
  };
}
export function fresh(
  kind: ObjectKind,
  full_name: string,
  parent: Entity,
  owner: string,
  id: string = randomUUID(),
): Entity {
  const now = Date.now();
  return {
    id,
    kind,
    full_name,
    parent_id: parent.id,
    owner,
    details: {},
    internal: {},
    location: null,
    created_by: owner,
    created_at: now,
    updated_by: owner,
    updated_at: now,
  };
}
export class Session {
  private cache = new Map<string, Entity>();
  readonly subjects = new Set<string>();
  private grants = new Map<string, Set<string>>();
  constructor(
    readonly sql: SQL,
    readonly user: Principal,
    readonly options: CatalogOptions,
    readonly warehouse: string,
  ) {}
  get draftCutoff() {
    return Date.now() - (this.options.icebergDraftTtlMs ?? 6 * 60 * 60 * 1000);
  }
  async init() {
    const id = principal(this.user.id);
    if (/^(role|group):/.test(id)) invalid('Reserved principal prefix');
    this.subjects.add(id);
    for (const group of this.user.groups ?? []) this.subjects.add('group:' + principal(group));
    if (this.user.admin) return;
    const placeholders = () => [...this.subjects].map(() => '?').join(',');
    const roles = await this.sql.query<{ role: string }>(
      `WITH RECURSIVE inherited(role) AS (
      SELECT role FROM uc_members WHERE member IN (${placeholders()})
      UNION SELECT m.role FROM uc_members m JOIN inherited i ON m.member='role:'||i.role
    ) SELECT role FROM inherited`,
      ...this.subjects,
    );
    for (const { role } of roles) this.subjects.add('role:' + role);
    const rows = await this.sql.query<{ object_id: string; privilege: string }>(
      `SELECT object_id,privilege FROM uc_grants WHERE principal IN (${placeholders()})`,
      ...this.subjects,
    );
    for (const { object_id, privilege } of rows) {
      let set = this.grants.get(object_id);
      if (!set) this.grants.set(object_id, (set = new Set()));
      set.add(privilege);
    }
  }
  async scan(where: string, ...values: Value[]): Promise<Entity[]> {
    const rows = await this.sql.query<Stored>('SELECT * FROM uc_objects WHERE ' + where, ...values);
    return rows.map((row) => ({
      ...row,
      created_at: Number(row.created_at),
      updated_at: Number(row.updated_at),
      details: JSON.parse(row.details),
      internal: JSON.parse(row.internal),
    }));
  }
  async find(where: string, ...values: Value[]): Promise<Entity[]> {
    const entities = await this.scan(where, ...values);
    for (const entity of entities) {
      this.cache.set(entity.id, entity);
    }
    return entities;
  }
  async byId(id: string): Promise<Entity> {
    return this.cache.get(id) ?? (await this.find('id=?', id))[0] ?? missing('Unknown resource ID');
  }
  async lookup(kind: ObjectKind, full: string) {
    return (await this.find('kind=? AND full_name=?', kind, full))[0];
  }
  async get(kind: Kind, full: string): Promise<Entity> {
    if (kind === 'metastore') {
      const root = (await this.lookup(kind, 'metastore'))!;
      if (full !== kind && full !== root.id) missing('Unknown metastore');
      return root;
    }
    return (await this.lookup(kind, qualified(full, kind))) ?? missing(`Unknown ${kind} ${full}`);
  }
  async parent(e: Entity) {
    return this.byId(e.parent_id!);
  }
  async can(e: Entity, privilege: Privilege): Promise<boolean> {
    if (this.user.admin) return true;
    for (
      let current: Entity | undefined = e;
      current;
      current = current.parent_id ? await this.parent(current) : undefined
    ) {
      const set = this.grants.get(current.id);
      if (
        this.subjects.has(current.owner) ||
        set?.has(privilege) ||
        (set?.has('ALL PRIVILEGES') && privilege !== 'MANAGE')
      )
        return true;
    }
    return false;
  }
  async require(e: Entity, p: Privilege) {
    if (!(await this.can(e, p))) denied(`${p} required on ${e.full_name}`);
  }
  async usage(e: Entity): Promise<boolean> {
    if (this.user.admin) return true;
    let cursor = e;
    while (cursor.parent_id) {
      if (cursor.kind === 'schema' && !(await this.can(cursor, 'USE SCHEMA'))) return false;
      if (cursor.kind === 'catalog' && !(await this.can(cursor, 'USE CATALOG'))) return false;
      cursor = await this.parent(cursor);
    }
    return true;
  }
  async use(e: Entity) {
    if (!(await this.usage(e))) denied('Catalog and schema usage required');
  }
  async visible(e: Entity) {
    if (this.user.admin) return true;
    if (!(await this.usage(e))) return false;
    if (e.kind === 'catalog' || e.kind === 'schema') return true;
    const checks: Privilege[] = ['READ METADATA', 'MANAGE'];
    if (e.kind === 'table') checks.push('SELECT');
    if (e.kind === 'volume') checks.push('READ VOLUME', 'WRITE VOLUME');
    if (e.kind === 'function' || e.kind === 'registered_model') checks.push('EXECUTE');
    if (e.kind === 'registered_model') checks.push('CREATE MODEL VERSION');
    if (e.kind === 'external_location')
      checks.push('READ FILES', 'WRITE FILES', 'CREATE EXTERNAL TABLE', 'CREATE EXTERNAL VOLUME');
    if (e.kind === 'credential') checks.push('CREATE EXTERNAL LOCATION');
    for (const p of checks) if (await this.can(e, p)) return true;
    return false;
  }
  async view(e: Entity, browse: boolean) {
    if (await this.visible(e)) return describe(e);
    if (
      browse &&
      (await this.can(e, 'BROWSE')) &&
      !['credential', 'staging', 'iceberg_draft'].includes(e.kind)
    ) {
      const { name, full_name, catalog_name, schema_name, comment, tags } = describe(e);
      return { name, full_name, catalog_name, schema_name, comment, tags, browse_only: true };
    }
    return undefined;
  }
  async insert(e: Entity) {
    if (await this.lookup(e.kind, e.full_name)) conflict(`${e.full_name} already exists`);
    await this.sql.run(
      `INSERT INTO uc_objects (id,kind,full_name,parent_id,owner,details,internal,location,created_by,created_at,updated_by,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      e.id,
      e.kind,
      e.full_name,
      e.parent_id,
      e.owner,
      JSON.stringify(e.details),
      JSON.stringify(e.internal),
      e.location,
      e.created_by,
      e.created_at,
      e.updated_by,
      e.updated_at,
    );
    await indexLocation(this.sql, e.id, e.kind, e.location);
    this.cache.set(e.id, e);
    await this.audit(e, 'create');
  }
  async save(e: Entity, action = 'update') {
    e.updated_at = Math.max(Date.now(), e.updated_at + 1);
    e.updated_by = this.user.id;
    await this.sql.run(
      `UPDATE uc_objects SET full_name=?,parent_id=?,owner=?,details=?,internal=?,location=?,updated_by=?,updated_at=? WHERE id=?`,
      e.full_name,
      e.parent_id,
      e.owner,
      JSON.stringify(e.details),
      JSON.stringify(e.internal),
      e.location,
      e.updated_by,
      e.updated_at,
      e.id,
    );
    this.cache.set(e.id, e);
    await this.audit(e, action);
  }
  async remove(e: Entity) {
    await this.audit(e, 'delete');
    await this.sql.run('DELETE FROM uc_objects WHERE id=?', e.id);
    this.cache.delete(e.id);
  }
  async audit(e: Entity, action: string) {
    await this.sql.run(
      'INSERT INTO uc_audit (id,ts,principal,action,kind,target,object_id) VALUES (?,?,?,?,?,?,?)',
      randomUUID(),
      Date.now(),
      this.user.id,
      action,
      e.kind,
      e.full_name,
      e.id,
    );
    if (e.kind === 'table' && ['create', 'update', 'rename', 'delete', 'commit'].includes(action)) {
      await recordChange(this, e, action);
    }
  }
}
