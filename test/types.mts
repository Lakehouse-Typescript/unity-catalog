import type { OpenLineageEvent } from 'openlineage';
import {
  createUnityCatalog,
  bearerTokens,
  UnityCatalogClient,
  type AuditEvent,
  type EventPage,
  type Policy,
  type TableInfo,
  type TemporaryCredentials,
} from '../src/index.js';
import type { Resource } from '../src/client.js';

export async function checkConsumer(token: string) {
  await using app = await createUnityCatalog({
    authenticate: bearerTokens({ [token]: { id: 'owner', admin: true } }),
  });
  const c: UnityCatalogClient = app.as({ id: 'owner', admin: true });
  const group = ['analyst'] as const;
  await c.createRole('readers', group);
  await c.updateRole('readers', { remove: group });
  const access = [{ principal: 'readers', add: ['SELECT'] }] as const;
  await c.grant('table', 'demo.dev.events', access);
  const table: TableInfo = await c.create('tables', {
    catalog_name: 'demo',
    schema_name: 'dev',
    name: 'events',
    table_type: 'MANAGED',
    data_source_format: 'DELTA',
    columns: [{ name: 'id', type_name: 'INT' }],
  });
  const creds: TemporaryCredentials = await c.credentials({ table_id: table.table_id, operation: 'READ' });
  const policy: Policy = {
    filter: { column: 'id', op: 'eq', attribute: 'region' },
    masks: { email: { type: 'null' } },
  };
  await c.setPolicy(table.full_name, policy);
  const rows = await c.rowsPage<{ id: number }>(table.full_name, { limit: 10 });
  const id: number | undefined = rows.rows[0]?.id;
  await c.rows(table.full_name, { delta_version: 0n });
  await c.rowsPage('demo.dev.archive', { iceberg_snapshot_id: '9007199254740993', limit: 1 });
  const iter: AsyncGenerator<{ id: number }> = c.iterateRows<{ id: number }>(
    table.full_name,
    rows.next_page_token ? { page_token: rows.next_page_token } : {},
  );
  await iter.return(undefined);
  const audit: EventPage<AuditEvent> = await c.auditPage({ target: table.full_name });
  const lineage: AsyncGenerator<OpenLineageEvent> = c.iterateLineage({ dataset: table.full_name });
  await lineage.return(undefined);
  // @ts-expect-error Lineage lookups require a dataset name.
  await c.lineagePage({ namespace: 'warehouse' });
  const model: Resource<'models'> = await c.get('models', 'demo.dev.model');
  const page = await c.list('models');
  const key = await c.get('credentials', 'stage');
  // @ts-expect-error Only the provider receives the stored secret.
  key.s3_compatible_access_key?.secret_access_key;
  // @ts-expect-error A table operation needs a table ID.
  await c.credentials({ operation: 'READ' });
  // @ts-expect-error Column types follow the Unity wire enum.
  await c.update('tables', table.full_name, { columns: [{ name: 'id', type_name: 'BAD' }] });
  // @ts-expect-error Model creation requires a catalog and a schema.
  await c.create('models', { name: 'demo' });
  return [id, audit.events[0]?.ts, model.id, creds.expiration_time, page.registered_models[0]?.full_name];
}
