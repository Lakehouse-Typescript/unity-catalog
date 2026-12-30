import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apiPath, createUnityCatalog, UnityCatalogClient, bearerTokens } from '../dist/index.js';
import { admin, user, fixture, scope, table, grantRead, fakeCredentials } from './helpers.mjs';

test('embedded and HTTP callers share identity, validation, lifecycle and error semantics', async (t) => {
  const { root, reader, app, endpoint } = await fixture(t, { maxRequestBytes: 600 });
  const anonymous = new UnityCatalogClient({ endpoint });
  assert.equal((await fetch(endpoint + '/health')).status, 200);
  await assert.rejects(anonymous.list('catalogs'), { status: 401, code: 'UNAUTHENTICATED' });
  await assert.rejects(reader.create('catalogs', { name: 'extra' }), { status: 403 });
  const embedded = app.as(admin);
  assert.deepEqual(await embedded.get('catalogs', 'MAIN'), await root.get('catalogs', 'main'));
  for (const name of ['a.b', 'space here', 'x/y', 'x\\y', '', '__proto__'])
    await assert.rejects(embedded.create('catalogs', { name }), { status: 400 });
  await assert.rejects(embedded.create('catalogs', { name: 'Main' }), { status: 409 });
  await assert.rejects(root.create('schemas', { catalog_name: 'absent', name: 'schema' }), { status: 404 });
  await assert.rejects(root.create('tables', { ...table, columns: [{ name: 'X' }, { name: 'x' }] }), {
    status: 400,
  });
  await assert.rejects(root.create('tables', { ...table, columns: [{ name: 'X', position: 2 }] }), {
    status: 400,
  });
  await assert.rejects(root.create('tables', { ...table, storage_location: 's3://a/../b' }), { status: 400 });
  await assert.rejects(root.create('tables', { ...table, storage_location: 's3://a/path%2Fb' }), {
    status: 400,
  });
  await assert.rejects(root.create('tables', { ...table, comment: 'x'.repeat(1000) }), { status: 413 });
  const request = (path) =>
    app.fetch(
      new Request(endpoint + apiPath + path, {
        method: 'POST',
        headers: { authorization: 'Bearer root' },
        body: '{',
      }),
    );
  assert.equal((await request('/catalogs')).status, 400);
  assert.equal((await request('/catalogs/%FF')).status, 400);
  await assert.rejects(app.listen(), /already/);
  await app.close();
  await app.close();
  await assert.rejects(embedded.get('catalogs', 'main'), { status: 503 });
  assert.throws(() => bearerTokens({}), /token/);
  await assert.rejects(createUnityCatalog({}), /authenticate/);
});
test('stable IDs, grants, version records and managed locations survive hierarchy changes and restart', async (t) => {
  const { root, reader, settings, app } = await fixture(t);
  const metastore = await root.request('GET', 'metastore_summary');
  const e = await root.create('tables', { ...table, data_source_format: 'PARQUET' });
  await grantRead(root);
  const model = await root.create('models', { ...scope, name: 'forecast' });
  const version = await root.createVersion({ ...scope, model_name: 'forecast', source: 'runs:/v1' });
  await root.update('schemas', 'main.sales', { new_name: 'rev' });
  await root.update('catalogs', 'main', { new_name: 'prod' });
  await root.update('tables', 'prod.rev.orders', { new_name: 'receipts', properties: { source: 'billing' } });
  const actual = await reader.get('tables', 'prod.rev.receipts');
  assert.equal(actual.table_id, e.table_id);
  assert.equal(actual.catalog_name, 'prod');
  assert.equal(actual.schema_name, 'rev');
  assert.equal(actual.properties.source, 'billing');
  assert.equal((await root.getVersion('prod.rev.forecast', 1)).id, version.id);
  assert.equal((await root.get('models', 'prod.rev.forecast')).storage_location, model.storage_location);
  await assert.rejects(root.get('tables', 'main.sales.orders'), { status: 404 });
  await assert.rejects(root.drop('catalogs', 'prod'), { status: 409 });
  await app.close();
  const reopened = await createUnityCatalog(settings);
  t.after(() => reopened.close());
  const client = reopened.as(admin);
  assert.deepEqual(await client.request('GET', 'metastore_summary'), metastore);
  assert.equal((await reopened.as(user).get('tables', 'prod.rev.receipts')).table_id, e.table_id);
  await client.drop('catalogs', 'prod', { force: true });
  await assert.rejects(client.get('tables', 'prod.rev.receipts'), { status: 404 });
  await assert.rejects(client.get('models', 'prod.rev.forecast'), { status: 404 });
  assert.deepEqual(await client.list('catalogs'), { catalogs: [] });
});
test('resuming a collection stops at a repeated starting token before fetching duplicate data', async () => {
  let requests = 0;
  const client = new UnityCatalogClient({
    endpoint: 'https://catalog.example',
    fetch: async (url) => {
      requests++;
      assert.equal(url.searchParams.get('page_token'), 'resume');
      return Response.json({ catalogs: [{ name: 'retail' }], next_page_token: 'resume' });
    },
  });
  const catalogs = client.iterate('catalogs', { page_token: 'resume' });
  assert.equal((await catalogs.next()).value.name, 'retail');
  await assert.rejects(catalogs.next(), { status: 502, code: 'INVALID_RESPONSE' });
  assert.equal(requests, 1);
});

test('ordered page tokens stay scoped across inserts, filters, schemas and discovery', async (t) => {
  const { root, reader } = await fixture(t);
  for (const name of ['z', 'm', 'b', 'd', 'a']) {
    await root.create('tables', {
      ...table,
      data_source_format: 'PARQUET',
      name,
      storage_location: 's3://demo/' + name,
    });
  }
  const first = await root.list('tables', { ...scope, max_results: 2 });
  assert.deepEqual(
    first.tables.map((t) => t.name),
    ['a', 'b'],
  );
  const token = first.next_page_token;
  await root.drop('tables', 'main.sales.a');
  await root.create('tables', { ...table, name: 'aa', storage_location: 's3://demo/aa' });
  const rest = await Array.fromAsync(root.iterate('tables', { ...scope, max_results: 1, page_token: token }));
  assert.deepEqual(
    rest.map((t) => t.name),
    ['d', 'm', 'z'],
  );
  await assert.rejects(root.list('volumes', { ...scope, page_token: token }), { status: 400 });
  await assert.rejects(root.list('tables', { ...scope, page_token: 'bad' }), { status: 400 });
  await assert.rejects(root.list('tables', { ...scope, max_results: -1 }), { status: 400 });
  await root.grant('catalog', 'main', [{ principal: 'vera', add: ['BROWSE'] }]);
  const browse = await reader.request('GET', 'tables', undefined, { ...scope, include_browse: true });
  assert.equal(browse.tables.length, 5);
  assert.equal(browse.tables[0].browse_only, true);
  assert.equal(browse.tables[0].storage_location, undefined);
  await assert.rejects(reader.get('tables', 'main.sales.d'), { status: 403 });
  await root.setTags('table', 'main.sales.d', { tier: 'gold' }, { card: { pii: 'sensitive' } });
  assert.deepEqual(
    (await reader.search({ tag: 'pii', value: 'sensitive' })).results.map((r) => r.name),
    ['d'],
  );
  assert.equal((await root.search({ tag: 'tier', value: 'gold' })).results.length, 1);
  await assert.rejects(root.update('tables', 'main.sales.d', { columns: [{ name: 'id' }] }), { status: 409 });
});
test('search resumes between kinds with the same name after a sparse first batch', async (t) => {
  const { app, reader, root } = await fixture(t);
  const local = app.as(admin);
  for (let i = 0; i < 101; i++) {
    await local.create('catalogs', { name: 'archive_' + i });
  }
  await root.create('tables', { ...table, comment: 'Quarterly REPORT' });
  await root.create('volumes', { ...scope, name: 'orders', volume_type: 'MANAGED', comment: 'report' });
  await root.grant('catalog', 'main', [{ principal: 'vera', add: ['BROWSE'] }]);
  const first = await reader.search({ q: 'Report', max_results: 1 });
  assert.deepEqual(
    first.results.map((row) => row.kind),
    ['table'],
  );
  assert.equal(first.results[0].browse_only, true);
  assert.ok(first.next_page_token);
  await root.drop('tables', 'main.sales.orders');
  const page_token = first.next_page_token;
  const last = await reader.search({ q: 'report', page_token, max_results: 1 });
  assert.deepEqual(
    last.results.map((row) => row.kind),
    ['volume'],
  );
  assert.equal(last.results[0].full_name, 'main.sales.orders');
  assert.equal(last.results[0].storage_location, undefined);
  assert.equal(last.next_page_token, undefined);
  await assert.rejects(reader.search({ q: 'orders', page_token }), { status: 400 });
});

test('volumes, views, functions and managed staging are independent typed resources', async (t) => {
  const { root, reader } = await fixture(t, { credentials: fakeCredentials });
  const volume = await root.create('volumes', { ...scope, name: 'files', volume_type: 'MANAGED' });
  assert.match(volume.storage_location, /__unitystorage\/volumes\//);
  const creds = await root.credentials({ volume_id: volume.volume_id, operation: 'WRITE_VOLUME' });
  assert.equal(creds.url, volume.storage_location);
  await assert.rejects(reader.credentials({ volume_id: volume.volume_id, operation: 'READ_VOLUME' }), {
    status: 403,
  });
  await assert.rejects(root.credentials({ table_id: volume.volume_id, operation: 'READ' }), { status: 404 });
  const fn = await root.create('functions', {
    ...scope,
    name: 'one',
    input_params: { parameters: [] },
    data_type: 'INT',
    full_data_type: 'INT',
    routine_body: 'SQL',
    routine_definition: '1',
    parameter_style: 'S',
    is_deterministic: true,
    sql_data_access: 'NO_SQL',
    is_null_call: false,
    security_type: 'DEFINER',
    specific_name: 'one',
  });
  assert.equal((await root.list('functions', scope)).functions[0].function_id, fn.function_id);
  const view = await root.create('tables', {
    ...scope,
    name: 'one',
    table_type: 'VIEW',
    view_definition: 'SELECT 1',
    columns: [{ name: 'one' }],
  });
  assert.equal(view.storage_location, undefined);
  await assert.rejects(root.credentials({ table_id: view.table_id, operation: 'READ' }), { status: 400 });
  const stage = await root.request('POST', 'staging-tables', { ...scope, name: 'events' });
  assert.deepEqual(await root.request('GET', 'tables/main.sales.events/exists'), { table_exists: false });
  assert.equal(
    (await root.credentials({ table_id: stage.id, operation: 'READ_WRITE' })).url,
    stage.staging_location,
  );
  await assert.rejects(
    root.create('tables', {
      ...table,
      name: 'other',
      table_type: 'MANAGED',
      storage_location: stage.staging_location,
    }),
    { status: 400 },
  );
  const e = await root.create('tables', {
    ...table,
    name: 'events',
    table_type: 'MANAGED',
    storage_location: stage.staging_location,
  });
  assert.equal(e.table_id, stage.id);
  assert.deepEqual(await root.request('GET', 'tables/main.sales.events/exists'), { table_exists: true });
  await root.drop('volumes', volume.full_name);
  await root.drop('functions', fn.full_name);
  await root.drop('tables', view.full_name);
});
test('independent connections coordinate concurrent versions and duplicate DDL', async (t) => {
  const { app, settings } = await fixture(t);
  const second = await createUnityCatalog(settings);
  t.after(() => second.close());
  const clients = [app.as(admin), second.as(admin)];
  const results = await Promise.allSettled(
    clients.map((c) => c.create('models', { ...scope, name: 'sales' })),
  );
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(results.find((r) => r.status === 'rejected').reason.status, 409);
  const versions = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      clients[i % 2].createVersion({ ...scope, model_name: 'sales', source: 'run-' + i }),
    ),
  );
  assert.deepEqual(
    versions.map((v) => v.version).sort((a, b) => a - b),
    Array.from({ length: 20 }, (_, i) => i + 1),
  );
  const [c] = clients;
  await assert.rejects(c.drop('models', 'main.sales.sales'), { status: 409 });
  await c.drop('models', 'main.sales.sales', { force: true });
});

test('table patches omit empty collections and follow Delta and view update rules', async (t) => {
  const { root } = await fixture(t);
  const physical = await root.create('tables', {
    ...table,
    data_source_format: 'PARQUET',
    properties: { tier: 'gold' },
  });
  const empty = { properties: {}, columns: [] };
  assert.deepEqual(await root.update('tables', physical.full_name, empty), physical);
  const edited = await root.update('tables', physical.full_name, { ...empty, comment: 'kept' });
  assert.deepEqual(edited.columns, physical.columns);
  assert.deepEqual(edited.properties, physical.properties);
  assert.equal(edited.comment, 'kept');
  for (const patch of [{ view_definition: 'SELECT 1' }, { view_dependencies: { dependencies: [] } }])
    await assert.rejects(root.update('tables', physical.full_name, patch), { code: 'FAILED_PRECONDITION' });
  const delta = await root.create('tables', {
    ...table,
    name: 'receipts',
    storage_location: 's3://demo/tables/receipts',
  });
  for (const patch of [
    { comment: 'new' },
    { comment: null },
    { properties: { key: 'v' } },
    { columns: [{ name: 'id' }] },
  ]) {
    await assert.rejects(root.update('tables', delta.full_name, { new_name: 'changed', ...patch }), {
      code: 'FAILED_PRECONDITION',
    });
    assert.deepEqual(await root.get('tables', delta.full_name), delta);
  }
  const renamed = await root.update('tables', delta.full_name, { ...empty, new_name: 'new_receipts' });
  assert.equal(renamed.table_id, delta.table_id);
  const deps = { dependencies: [{ table: { table_full_name: physical.full_name } }] };
  const view = await root.create('tables', {
    ...scope,
    name: 'summary',
    table_type: 'VIEW',
    columns: [{ name: 'id' }],
    view_definition: 'SELECT id FROM main.sales.orders',
    view_dependencies: deps,
  });
  assert.deepEqual(
    (await root.update('tables', view.full_name, { comment: 'initial' })).view_dependencies,
    deps,
  );
  const updated = await root.update('tables', view.full_name, { view_definition: 'SELECT 1 AS id' });
  assert.equal(updated.view_dependencies, undefined);
});

test('directory index detects parents, children and storage aliases and releases removed roots', async (t) => {
  const { root, settings, app } = await fixture(t);
  const path = 's3://demo/warehouse/year=2026/orders';
  const volume = (name, storage_location) =>
    root.create('volumes', { ...scope, name, volume_type: 'EXTERNAL', storage_location });
  const existing = await root.create('tables', { ...table, storage_location: path });
  for (const other of [
    's3a://demo/warehouse/year=2026/orders',
    's3://demo',
    's3://demo/warehouse',
    's3a://demo/warehouse/year=2026/orders/data',
  ])
    await assert.rejects(volume('collision', other), { status: 409 });
  await volume('sibling', path + '_archive');
  await volume('other', 's3://demo2/warehouse');
  const staged = await root.request('POST', 'staging-tables', { ...scope, name: 'draft' });
  assert.deepEqual(
    await root.request('GET', 'staging-tables', undefined, { full_name: 'main.sales.draft' }),
    staged,
  );
  await assert.rejects(
    root.create('tables', { ...table, name: 'draft', table_type: 'MANAGED', storage_location: undefined }),
    { status: 409 },
  );
  await root.request('DELETE', 'staging-tables/' + staged.id);
  await root.create('tables', {
    ...table,
    name: 'draft',
    table_type: 'MANAGED',
    storage_location: undefined,
  });
  await app.close();
  const reopened = await createUnityCatalog(settings);
  t.after(() => reopened.close());
  const api = reopened.as(admin);
  await assert.rejects(api.create('tables', { ...table, name: 'other', storage_location: path + '/data' }), {
    status: 409,
  });
  await api.drop('tables', existing.full_name);
  await api.create('tables', { ...table, name: 'other', storage_location: path + '/data' });
  await api.drop('schemas', 'main.sales', { force: true });
  await api.create('schemas', { catalog_name: 'main', name: 'sales' });
  await api.create('tables', { ...table, storage_location: 's3://demo/warehouse' });
});
