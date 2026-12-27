import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createUnityCatalog, bearerTokens, UnityCatalogClient, localRows } from '../dist/index.js';

export const admin = { id: 'owner', admin: true };
export const user = { id: 'vera', groups: ['finance'], attributes: { region: 'eu' } };
export const authenticate = bearerTokens({ root: admin, reader: user });
export const scope = { catalog_name: 'main', schema_name: 'sales' };
export const table = {
  ...scope,
  name: 'orders',
  table_type: 'EXTERNAL',
  data_source_format: 'DELTA',
  columns: [
    { name: 'id', type_name: 'INT' },
    { name: 'region', type_name: 'STRING' },
    { name: 'card', type_name: 'STRING' },
  ],
  storage_location: 's3://demo/tables/orders',
};
export function fakeCredentials() {
  return {
    expiration_time: Date.now() + 120000,
    aws_temp_credentials: {
      access_key_id: 'temporary',
      secret_access_key: 'example',
      session_token: 'scoped',
    },
  };
}
export async function fixture(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'unity-test-'));
  let database = join(dir, 'db.sqlite');
  if (process.env.UC_TEST_DATABASE) {
    const { Client } = (await import('pg')).default;
    const uri = new URL(process.env.UC_TEST_DATABASE);
    const name = 'uc_' + randomUUID().replaceAll('-', '');
    const pg = new Client({ connectionString: uri.href });
    await pg.connect();
    try {
      await pg.query('CREATE SCHEMA ' + name);
    } finally {
      await pg.end();
    }
    uri.searchParams.set('options', '-c search_path=' + name);
    database = uri.href;
  }
  const errors = [];
  const settings = {
    database,
    warehouse: join(dir, 'warehouse'),
    readRows: localRows(join(dir, 'warehouse')),
    authenticate,
    onError: (e) => {
      errors.push(e);
      console.error(e);
    },
    ...options,
  };
  const app = await createUnityCatalog(settings);
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
    if (errors.length) throw errors[0];
  });
  const { port } = await app.listen();
  const endpoint = 'http://127.0.0.1:' + port;
  const root = new UnityCatalogClient({ endpoint, token: 'root' });
  const reader = new UnityCatalogClient({ endpoint, token: 'reader' });
  await root.create('catalogs', { name: 'Main' });
  await root.create('schemas', { catalog_name: 'MAIN', name: 'Sales' });
  return { app, root, reader, endpoint, settings, dir };
}
export async function grantRead(root, principal = 'vera') {
  for (const [kind, full, add] of [
    ['catalog', 'main', ['USE CATALOG']],
    ['schema', 'main.sales', ['USE SCHEMA']],
    ['table', 'main.sales.orders', ['SELECT']],
  ]) {
    await root.grant(kind, full, [{ principal, add }]);
  }
}
