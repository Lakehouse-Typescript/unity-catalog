// Run `npm run demo` from the repository root.

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UnityCatalog } from 'iceberg-typescript/unity-catalog';
import { bearerTokens, createUnityCatalog, localRows, UnityCatalogClient } from 'unity-catalog';

const warehouse = await mkdtemp(join(tmpdir(), 'retail-'));
const token = randomUUID();
const readerToken = randomUUID();
const owner = { id: 'owner', admin: true };
const app = await createUnityCatalog({
  warehouse,
  readRows: localRows(warehouse),
  authenticate: bearerTokens({
    [token]: owner,
    [readerToken]: { id: 'mira', attributes: { region: 'eu' } },
  }),
});
try {
  const { port } = await app.listen();
  const endpoint = 'http://127.0.0.1:' + port;
  const admin = app.as(owner);
  await admin.create('catalogs', { name: 'retail' });
  const ice = await UnityCatalog.connect({
    workspaceUrl: endpoint,
    catalog: 'retail',
    allowLocalFileIO: true,
    credentials: { authHeaders: async () => [{ key: 'Authorization', value: 'Bearer ' + token }] },
  });
  const orders = { namespace: ['sales'], name: 'orders' };
  await ice.createNamespace(orders.namespace);
  await ice.createTable(orders, {
    type: 'struct',
    'schema-id': 0,
    fields: [
      { id: 1, name: 'order_id', type: 'int', required: true },
      { id: 2, name: 'region', type: 'string', required: true },
      { id: 3, name: 'account', type: 'string', required: true },
    ],
  });
  await ice.append(orders, [
    { order_id: 101, region: 'eu', account: 'ACCT-2307' },
    { order_id: 102, region: 'us', account: 'ACCT-1099' },
  ]);
  const full = 'retail.sales.orders';
  await admin.createRole('analysts', ['mira']);
  const principal = 'role:analysts';
  await admin.grant('catalog', 'retail', [{ principal, add: ['USE CATALOG'] }]);
  await admin.grant('schema', 'retail.sales', [{ principal, add: ['USE SCHEMA'] }]);
  await admin.grant('table', full, [{ principal, add: ['SELECT'] }]);
  await admin.setPolicy(full, {
    filter: { column: 'region', op: 'eq', attribute: 'region' },
    masks: { account: { type: 'last4' } },
    exempt: ['owner'],
  });
  const reader = new UnityCatalogClient({ endpoint, token: readerToken });
  console.log(await reader.rows(full));
} finally {
  await app.close();
  await rm(warehouse, { recursive: true, force: true });
}
