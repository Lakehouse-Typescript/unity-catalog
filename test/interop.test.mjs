import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { mkdir, writeFile, readFile, stat } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { fixture, table, scope, fakeCredentials, grantRead } from './helpers.mjs';
import { createMetadata, stringifyIcebergJson } from 'iceberg-typescript/metadata';
import { createUnityCatalog } from '../dist/index.js';

const local = process.env.UC_LOCAL_STACK === '1';
const { UnityCatalog } = await import(
  local ? '../../iceberg-typescript/dist/entrypoints/unity-catalog.js' : 'iceberg-typescript/unity-catalog'
);
const delta = await import(local ? '../../delta typescript/dist/index.js' : 'delta-typescript');
const { MlflowClient } = await import(
  local ? '../../mlflow-typescript/dist/client.js' : 'mlflow-typescript/client'
);
const { createRunEvent, OpenLineageClient } = await import(
  local ? '../../openlineage-typescript/dist/index.js' : 'openlineage'
);
const schema = {
  type: 'struct',
  'schema-id': 0,
  fields: [{ name: 'id', type: 'int', required: true, id: 1 }],
};
const id = { namespace: ['sales'], name: 'orders' };
function connect(workspaceUrl, token = 'root', extra = {}) {
  return UnityCatalog.connect({
    workspaceUrl,
    catalog: 'main',
    allowLocalFileIO: true,
    credentials: { authHeaders: async () => [{ key: 'Authorization', value: 'Bearer ' + token }] },
    ...extra,
  });
}
test('Iceberg creates a managed table, appends real Parquet rows and shares its namespace with Unity', async (t) => {
  const { root, endpoint, app, settings } = await fixture(t);
  const ice = await connect(endpoint);
  assert.deepEqual(await ice.listNamespaces(), [['sales']]);
  await ice.createNamespace(['ops'], { team: 'blue' });
  await ice.updateNamespaceProperties(['ops'], { updates: { team: 'red' } });
  assert.deepEqual(await ice.loadNamespace(['ops']), { team: 'red' });
  await ice.createTable(id, schema);
  await ice.append(id, [{ id: 21 }, { id: 32 }]);
  assert.equal(await ice.countRows(id), 2n);
  assert.deepEqual(await root.rows('main.sales.orders'), [{ id: 21 }, { id: 32 }]);
  await ice.updateProperties(id, { source: 'web' });
  const loaded = await ice.loadTableMetadata(id);
  assert.equal(loaded.metadata.properties.source, 'web');
  assert.equal(await ice.loadTableMetadataIfChanged(id, loaded.etag), undefined);
  const uc = await root.get('tables', 'main.sales.orders');
  assert.equal(uc.columns[0].type_name, 'INT');
  assert.equal(uc.metadata_location, loaded.metadataLocation);
  assert.ok((await readFile(new URL(uc.metadata_location))).length > 0);
  await ice.renameTable(id, { namespace: ['ops'], name: 'moved' });
  assert.deepEqual(await ice.listTables(['sales']), []);
  assert.equal((await root.get('tables', 'main.ops.moved')).table_id, uc.table_id);
  await app.close();
  const reopened = await createUnityCatalog(settings);
  t.after(() => reopened.close());
  const { port } = await reopened.listen();
  const after = await connect('http://127.0.0.1:' + port);
  assert.equal(await after.countRows({ namespace: ['ops'], name: 'moved' }), 2n);
});
test('Iceberg registers existing metadata, enforces policy and preserves files on unregister', async (t) => {
  const { root, endpoint, settings } = await fixture(t);
  const dir = join(settings.warehouse, 'imported');
  const pointer = pathToFileURL(join(dir, 'metadata', 'v1.metadata.json'));
  await mkdir(join(dir, 'metadata'), { recursive: true });
  const m = createMetadata(pathToFileURL(dir).href, schema);
  await writeFile(pointer, stringifyIcebergJson(m));
  const ice = await connect(endpoint);
  await ice.registerTable(id, pointer);
  assert.equal((await root.get('tables', 'main.sales.orders')).data_source_format, 'ICEBERG');
  await grantRead(root);
  const reader = await connect(endpoint, 'reader');
  assert.equal((await reader.loadTableMetadata(id)).metadataLocation, pointer.href);
  await root.setPolicy('main.sales.orders', {
    filter: { column: 'id', op: 'gt', value: 0 },
    exempt: ['owner'],
  });
  await assert.rejects(reader.loadTableMetadata(id), /governed|denied|403/i);
  const removed = await ice.unregisterTable(id);
  assert.equal(removed.metadataLocation, pointer.href);
  assert.deepEqual(await ice.listTables(['sales']), []);
  assert.ok((await readFile(pointer)).length > 0);
});
test('Iceberg multi-table conflicts roll back the catalog pointers together', async (t) => {
  const { endpoint, root } = await fixture(t);
  const ice = await connect(endpoint);
  const other = { namespace: ['sales'], name: 'stock' };
  for (const x of [id, other]) await ice.createTable(x, schema);
  const change = (identifier, requirements = []) => ({
    identifier,
    requirements,
    updates: [{ action: 'set-properties', updates: { team: 'blue' } }],
  });
  const commit = (changes) =>
    root.request('POST', 'iceberg-rest/v1/main/transactions/commit', { 'table-changes': changes });
  const old = await ice.loadTableMetadata(id);
  await assert.rejects(
    commit([change(id), change(other, [{ type: 'assert-current-schema-id', 'current-schema-id': 999 }])]),
    { status: 409 },
  );
  assert.equal((await ice.loadTableMetadata(id)).metadataLocation, old.metadataLocation);
  await commit([change(id), change(other)]);
  assert.equal((await ice.loadTableMetadata(other)).metadata.properties.team, 'blue');
});
test('Delta client opens real files with scoped, short-lived credentials', async (t) => {
  const issued = [];
  const { dir, root, endpoint } = await fixture(t, {
    credentials: (scope) => {
      issued.push(scope);
      return fakeCredentials();
    },
  });
  const path = join(dir, 'warehouse', 'delta');
  const schema = { type: 'struct', fields: [{ name: 'id', type: 'integer', nullable: false, metadata: {} }] };
  await delta.createTable(path, schema, { rows: [{ id: 7 }] });
  const e = await root.create('tables', {
    ...table,
    storage_location: path,
    columns: [{ name: 'id', type_name: 'INT' }],
  });
  await grantRead(root);
  const client = new delta.UnityCatalogClient({ endpoint, token: 'reader' });
  const opened = await client.openTable('main.sales.orders', {
    storage: (info, c) => {
      assert.equal(info.table_id, e.table_id);
      assert.equal(c.aws_temp_credentials.session_token, 'scoped');
      return new delta.FileStorage(info.storage_location);
    },
  });
  assert.deepEqual(await opened.read(), [{ id: 7 }]);
  assert.equal(issued[0].write, false);
  await assert.rejects(client.resolveTable('main.sales.orders', 'READ_WRITE'), { statusCode: 403 });
  assert.equal(issued.length, 1);
  await root.setPolicy(e.full_name, { masks: { id: { type: 'redact', value: 42 } } });
  assert.deepEqual(await root.rows(e.full_name), [{ id: 42 }]);
  await assert.rejects(client.resolveTable(e.full_name), { statusCode: 403 });
});
test('MLflow and Unity share registered models, aliases, version numbers and lifecycle', async (t) => {
  const { root, endpoint } = await fixture(t, { credentials: fakeCredentials });
  const ml = new MlflowClient({ trackingUri: endpoint, token: 'root' });
  const model = 'main.sales.forecast';
  await ml.createRegisteredModel(model, { description: 'Daily' });
  assert.equal((await root.get('models', model)).comment, 'Daily');
  const first = await ml.createModelVersion(model, 'runs:/r1/artifact', { runId: 'r1' });
  assert.equal(first.version, '1');
  assert.equal((await root.getVersion(model, 1)).status, 'READY');
  const second = await root.createVersion({ ...scope, model_name: 'forecast', source: 's3://demo/run2' });
  assert.equal(second.status, 'PENDING_REGISTRATION');
  await root.finalizeVersion(model, 2);
  await ml.setRegisteredModelAlias(model, 'champion', '2');
  assert.equal((await ml.getModelVersionByAlias(model, 'champion')).source, second.source);
  await ml.setRegisteredModelTag(model, 'tier', 'gold');
  assert.equal((await root.get('models', model)).tags.tier, 'gold');
  await ml.renameRegisteredModel(model, 'main.sales.demand');
  assert.equal((await root.getVersion('main.sales.demand', 2)).model_name, 'demand');
  await ml.deleteModelVersion('main.sales.demand', '2');
  assert.equal((await ml.createModelVersion('main.sales.demand', 'runs:/r3/artifact')).version, '3');
});
test('OpenLineage events round-trip and retry delivery after a restart', async (t) => {
  const events = [];
  let offline = true;
  const transport = {
    async emit(event) {
      if (offline) throw new Error('offline');
      events.push(event);
    },
  };
  const { root, endpoint, app, settings } = await fixture(t, {
    lineage: new OpenLineageClient({ transport }),
  });
  await root.create('tables', table);
  await assert.rejects(app.flushLineage(), /offline/);
  offline = false;
  await app.close();
  const reopened = await createUnityCatalog(settings);
  t.after(() => reopened.close());
  assert.equal(await reopened.flushLineage(), 1);
  assert.equal(await reopened.flushLineage(), 0);
  assert.equal(events[0].outputs[0].name, 'main.sales.orders');
  const event = createRunEvent({
    eventType: 'COMPLETE',
    producer: endpoint,
    job: { name: 'sales', namespace: 'jobs' },
    run: { runId: crypto.randomUUID() },
    inputs: [{ namespace: 'main', name: 'customers' }],
    outputs: [{ namespace: 'main', name: 'orders' }],
  });
  const send = () =>
    reopened.fetch(
      new Request(endpoint + '/api/v1/lineage', {
        method: 'POST',
        headers: { authorization: 'Bearer root' },
        body: JSON.stringify(event),
      }),
    );
  assert.equal((await send()).status, 200);
  assert.equal((await send()).status, 200);
  const list = await reopened
    .as({ id: 'owner', admin: true })
    .request('GET', 'lineage', undefined, { dataset: 'customers' });
  assert.deepEqual(list.events, [event]);
});
test('staged Iceberg append publishes once and keeps the draft out of discovery', async (t) => {
  const { root, endpoint } = await fixture(t);
  const ice = await connect(endpoint);
  await ice.createTransaction(id, { schema }, async (draft) => {
    assert.deepEqual((await root.list('tables', scope)).tables, []);
    await draft.append([{ id: 4 }]);
  });
  assert.equal(await ice.countRows(id), 1n);
  assert.equal((await root.list('tables', scope)).tables.length, 1);
});
test('delegated credentials respect the Iceberg reader and writer grants on refresh', async (t) => {
  const calls = [];
  const { root, endpoint } = await fixture(t, {
    credentials: (c) => {
      calls.push(c);
      return fakeCredentials();
    },
  });
  const ice = await connect(endpoint, 'root', { accessDelegation: 'vended-credentials' });
  await ice.createTable(id, schema);
  assert.equal(calls.at(-1).write, true);
  await grantRead(root);
  const reader = await connect(endpoint, 'reader', { accessDelegation: 'vended-credentials' });
  const response = await reader.loadTableMetadata(id);
  assert.equal(response.storageCredentials[0].config['s3.session-token'], 'scoped');
  assert.equal(calls.at(-1).write, false);
  assert.equal((await reader.loadTableCredentials(id)).length, 1);
  await root.grant('table', 'main.sales.orders', [{ principal: 'vera', remove: ['SELECT'] }]);
  await assert.rejects(reader.loadTableCredentials(id), /403|denied|SELECT/i);
  assert.equal(calls.length, 3);
});
test('OpenLineage HTTP transport sends validated batches and events with a shared dataset', async (t) => {
  const { HttpTransport } = await import(
    local ? '../../openlineage-typescript/dist/index.js' : 'openlineage'
  );
  const { root, endpoint } = await fixture(t);
  const client = new OpenLineageClient({ transport: new HttpTransport({ url: endpoint, apiKey: 'root' }) });
  const event = () =>
    createRunEvent({
      producer: endpoint,
      job: { namespace: 'jobs', name: 'summary' },
      run: { runId: crypto.randomUUID() },
      eventType: 'COMPLETE',
      outputs: [{ namespace: 'sales', name: 'report' }],
    });
  await client.emitBatch([event(), event()]);
  await client.emit(event());
  assert.equal(
    (await root.request('GET', 'lineage', undefined, { namespace: 'sales', dataset: 'report' })).events
      .length,
    3,
  );
});
test('failed credential issuance rolls back Iceberg creation before its name becomes visible', async (t) => {
  const { root, endpoint } = await fixture(t, {
    credentials: () => {
      throw new Error('provider unavailable');
    },
  });
  const ice = await connect(endpoint, 'root', {
    accessDelegation: 'vended-credentials',
    properties: { 'rest.client.max-retries': '0' },
  });
  await assert.rejects(ice.createTable(id, schema), /credentials|503/i);
  assert.deepEqual((await root.list('tables', scope)).tables, []);
});

test('Unity edits publish Iceberg metadata, preserve properties and roll back invalid changes', async (t) => {
  const { root, endpoint } = await fixture(t);
  const ice = await connect(endpoint);
  const full = 'main.sales.orders';
  await ice.createTable(id, schema);
  await ice.updateProperties(id, { team: 'retail' });
  const old = await ice.loadTableMetadata(id);
  const saved = await root.update('tables', full, { properties: { domain: 'finance' } });
  const changed = await ice.loadTableMetadataIfChanged(id, old.etag);
  assert.equal(saved.metadata_location, changed.metadataLocation);
  assert.equal(changed.metadata['metadata-log'].at(-1)['metadata-file'], old.metadataLocation);
  assert.deepEqual(changed.metadata.properties, { domain: 'finance', team: 'retail' });
  await ice.updateProperties(id, { tier: 'gold' });
  const current = await root.get('tables', full);
  assert.deepEqual(current.properties, { domain: 'finance', team: 'retail', tier: 'gold' });
  assert.deepEqual(await root.update('tables', full, { properties: {}, columns: [] }), current);
  await assert.rejects(
    root.update('tables', full, {
      new_name: 'invalid',
      properties: { 'write.data.path': 's3://another/table' },
    }),
    { status: 400 },
  );
  assert.deepEqual(await root.get('tables', full), current);
  const moved = await root.update('tables', full, {
    new_name: 'sales_q1',
    comment: 'retail',
    properties: { tier: 'bronze' },
  });
  assert.equal(moved.comment, 'retail');
  assert.equal((await ice.loadTableMetadata({ ...id, name: 'sales_q1' })).metadata.properties.tier, 'bronze');
});

test('first and subsequent appends to registered Iceberg tables each emit one commit', async (t) => {
  const published = [];
  const { root, endpoint, settings, app } = await fixture(t, {
    lineage: { emit: async (event) => published.push(event) },
  });
  const dir = join(settings.warehouse, 'imported');
  await mkdir(join(dir, 'metadata'), { recursive: true });
  const pointer = pathToFileURL(join(dir, 'metadata', 'v1.metadata.json'));
  await writeFile(pointer, stringifyIcebergJson(createMetadata(pathToFileURL(dir).href, schema)));
  const ice = await connect(endpoint);
  await ice.registerTable(id, pointer);
  await ice.append(id, [{ id: 10 }]);
  assert.equal(await app.flushLineage(), 2);
  assert.deepEqual(published.map((e) => e.job.name).sort(), ['table.commit', 'table.create']);
  await ice.append(id, [{ id: 11 }]);
  assert.equal(await app.flushLineage(), 1);
  const history = await root.request('GET', 'lineage', undefined, { dataset: 'main.sales.orders' });
  assert.equal(history.events.filter((e) => e.job.name === 'table.commit').length, 2);
  assert.equal(await app.flushLineage(), 0);
});

test('abandoned Iceberg drafts allow retry immediately and after a restart', async (t) => {
  const { root, app, settings, endpoint } = await fixture(t);
  const ice = await connect(endpoint);
  const abort = () =>
    ice.createTransaction(id, { schema }, async () => {
      throw new Error('stop before commit');
    });
  await assert.rejects(abort(), /stop before commit/);
  await assert.rejects(abort(), /stop before commit/);
  assert.deepEqual((await root.search({ q: 'orders' })).results, []);
  await app.close();
  const reopened = await createUnityCatalog(settings);
  t.after(() => reopened.close());
  const { port } = await reopened.listen();
  const after = await connect('http://127.0.0.1:' + port);
  await after.createTransaction(id, { schema }, async (draft) => {
    await draft.append([{ id: 3 }]);
  });
  assert.equal(await after.countRows(id), 1n);
  const other = { ...id, name: 'more' };
  await assert.rejects(
    after.createTransaction(other, { schema }, async () => {
      throw new Error('cancel');
    }),
    /cancel/,
  );
  await after.createTable(other, schema);
  assert.equal((await after.listTables(['sales'])).length, 2);
});

test('two Iceberg drafts can write independently and the first commit wins', async (t) => {
  const { root, endpoint } = await fixture(t);
  const ice = await connect(endpoint);
  await assert.rejects(
    ice.createTransaction(id, { schema }, async (first) => {
      await first.append([{ id: 1 }]);
      await ice.createTransaction(id, { schema }, async (second) => {
        await second.append([{ id: 2 }]);
      });
    }),
    { status: 409 },
  );
  assert.deepEqual(await root.rows('main.sales.orders'), [{ id: 2 }]);
  assert.equal((await root.list('tables', scope)).tables.length, 1);
});

test('MLflow chooses ready versions per stage and pages by version within a model', async (t) => {
  const { root, endpoint } = await fixture(t);
  const ml = new MlflowClient({ trackingUri: endpoint, token: 'root' });
  const model = 'main.sales.forecast';
  const filter = "name = '" + model + "'";
  await ml.createRegisteredModel(model);
  await ml.createModelVersion(model, 'runs:/r1/artifact');
  await root.createVersion({ ...scope, model_name: 'forecast', source: 's3://demo/run2' });
  assert.deepEqual(
    (await ml.getLatestModelVersions(model)).map((v) => v.version),
    ['1'],
  );
  assert.deepEqual(
    (await ml.getLatestModelVersions(model, ['none'])).map((v) => v.version),
    ['1'],
  );
  const first = await ml.searchModelVersions({ filter, maxResults: 1 });
  assert.deepEqual(
    first.items.map((v) => v.version),
    ['2'],
  );
  assert.ok(first.nextPageToken);
  await ml.createModelVersion(model, 'runs:/r3/artifact');
  const last = await ml.searchModelVersions({ filter, maxResults: 1, pageToken: first.nextPageToken });
  assert.deepEqual(
    last.items.map((v) => v.version),
    ['1'],
  );
  assert.equal(last.nextPageToken, undefined);
  await ml.createRegisteredModel('main.sales.other');
  await assert.rejects(
    ml.searchModelVersions({ filter: "name = 'main.sales.other'", pageToken: first.nextPageToken }),
  );
  const asc = await ml.searchModelVersions({ filter, maxResults: 2, orderBy: ['version ASC'] });
  assert.deepEqual(
    asc.items.map((v) => v.version),
    ['1', '2'],
  );
  await assert.rejects(
    ml.searchModelVersions({ filter, orderBy: ['version DESC'], pageToken: asc.nextPageToken }),
  );
  await ml.transitionModelVersionStage(model, '3', 'Production');
  assert.deepEqual(
    (await ml.getLatestModelVersions(model, ['production'])).map((v) => v.version),
    ['3'],
  );
  await root.finalizeVersion(model, 2);
  assert.deepEqual(
    (await ml.getLatestModelVersions(model)).map((v) => v.version),
    ['3', '2'],
  );
});

test('expired drafts reject late commits and ordinary creation can reuse the name', async (t) => {
  const { endpoint, root } = await fixture(t, { icebergDraftTtlMs: 60000 });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const ice = await connect(endpoint);
  await assert.rejects(
    ice.createTransaction(id, { schema }, async (draft) => {
      await draft.append([{ id: 1 }]);
      now += 60001;
    }),
    { status: 400, message: /expired Iceberg draft/ },
  );
  assert.deepEqual((await root.list('tables', scope)).tables, []);
  await ice.createTable(id, schema);
  assert.equal(await ice.countRows(id), 0n);
});

test('local Delta and Iceberg scans detect changing data between pages', async (t) => {
  const { root, endpoint, settings } = await fixture(t);
  const path = join(settings.warehouse, 'delta-paging');
  const columns = [{ name: 'id', type_name: 'INT' }];
  const deltaTable = await delta.createTable(
    path,
    { type: 'struct', fields: [{ name: 'id', type: 'integer', nullable: false, metadata: {} }] },
    { rows: [{ id: 1 }, { id: 2 }] },
  );
  const registered = await root.create('tables', {
    ...table,
    columns,
    name: 'delta_orders',
    storage_location: path,
  });
  const before = await root.rowsPage(registered.full_name, { limit: 1 });
  assert.ok(before.next_page_token);
  await deltaTable.append([{ id: 3 }]);
  await assert.rejects(root.rowsPage(registered.full_name, { page_token: before.next_page_token }), {
    code: 'STALE_PAGE_TOKEN',
  });
  const ice = await connect(endpoint);
  await ice.createTable(id, schema);
  await ice.append(id, [{ id: 1 }, { id: 2 }]);
  const page = await root.rowsPage('main.sales.orders', { limit: 1 });
  assert.ok(page.next_page_token);
  await ice.append(id, [{ id: 3 }]);
  await assert.rejects(root.rowsPage('main.sales.orders', { page_token: page.next_page_token }), {
    status: 400,
  });
  for (const full of [registered.full_name, 'main.sales.orders']) {
    const rows = await Array.fromAsync(root.iterateRows(full, { limit: 1 }));
    assert.deepEqual(rows.map((row) => row.id).sort(), [1, 2, 3]);
  }
});

test('pinned local scans resume after an append and catalog restart in both formats', async (t) => {
  const { app, root, endpoint, settings } = await fixture(t);
  const path = join(settings.warehouse, 'history');
  const rows = [{ id: 1 }, { id: 2 }, { id: 3 }];
  const source = await delta.createTable(
    path,
    {
      type: 'struct',
      fields: [{ name: 'id', type: 'integer', nullable: false, metadata: {} }],
    },
    { rows },
  );
  const registered = await root.create('tables', {
    ...table,
    name: 'history',
    storage_location: path,
    columns: [{ name: 'id', type_name: 'INT' }],
  });
  const ice = await connect(endpoint);
  await ice.createTable(id, schema);
  await ice.append(id, rows);
  const snapshot = (await ice.loadTableMetadata(id)).metadata['current-snapshot-id'];
  const targets = [
    [registered.full_name, { delta_version: source.version }],
    ['main.sales.orders', { iceberg_snapshot_id: snapshot }],
  ];
  const before = await Promise.all(
    targets.map(([name, version]) => root.rowsPage(name, { ...version, limit: 1 })),
  );
  await source.append([{ id: 4 }]);
  await ice.append(id, [{ id: 4 }]);
  await app.close();
  const restored = await createUnityCatalog(settings);
  t.after(() => restored.close());
  const reader = restored.as({ id: 'owner', admin: true });
  for (const [i, [name, version]] of targets.entries()) {
    const first = before[i];
    const page_token = first.next_page_token;
    const same = i ? { iceberg_snapshot_id: String(snapshot) } : { delta_version: 0 };
    const next = await reader.rowsPage(name, { ...same, page_token });
    assert.deepEqual([...first.rows, ...next.rows], rows);
    assert.deepEqual(await reader.rows(name, version), rows);
    assert.deepEqual(await Array.fromAsync(reader.iterateRows(name, { ...version, limit: 1 })), rows);
    assert.equal((await reader.rows(name)).length, 4);
    await assert.rejects(reader.rowsPage(name, { page_token }), { status: 400 });
    const missing = i ? { iceberg_snapshot_id: '9223372036854775807' } : { delta_version: 2 };
    await assert.rejects(reader.rowsPage(name, { ...missing, page_token }), { status: 400 });
    await assert.rejects(reader.rows(name, missing), { status: 404 });
  }
});

test('historical rows follow renamed fields, reused names and current masks in both formats', async (t) => {
  const { root, endpoint, settings } = await fixture(t);
  const path = join(settings.warehouse, 'mapped');
  const field = (name, type) => ({ name, type, nullable: true, metadata: {} });
  const rows = [
    { id: 1, code: 'private-1200' },
    { id: 2, code: 'private-9000' },
  ];
  const source = await delta.createTable(
    path,
    { type: 'struct', fields: [field('id', 'integer'), field('code', 'string')] },
    { columnMapping: 'name', rows },
  );
  const registered = await root.create('tables', {
    ...table,
    name: 'mapped',
    storage_location: path,
    columns: [
      { name: 'id', type_name: 'INT' },
      { name: 'code', type_name: 'STRING' },
    ],
  });
  const ice = await connect(endpoint);
  await ice.createTable(id, {
    ...schema,
    fields: [...schema.fields, { id: 2, name: 'code', type: 'string', required: false }],
  });
  await ice.append(id, rows);
  const snapshot = (await ice.loadTableMetadata(id)).metadata['current-snapshot-id'];
  const targets = [
    [registered.full_name, { delta_version: source.version }],
    ['main.sales.orders', { iceberg_snapshot_id: snapshot }],
  ];
  const before = await Promise.all(
    targets.map(([name, version]) => root.rowsPage(name, { ...version, limit: 1 })),
  );
  await ice.updateSchema(id, (edit) => edit.renameColumn('code', 'card'));
  await ice.updateSchema(id, (edit) => edit.addColumn('code', 'string'));
  const renamed = await source.renameColumn('code', 'card');
  const changed = await renamed.addColumns([field('code', 'string')]);
  const file_name = String(changed.version).padStart(20, '0') + '.json';
  const log = await stat(join(path, '_delta_log', file_name));
  await root.request('POST', 'delta/preview/commits', {
    table_id: registered.table_id,
    table_uri: registered.storage_location,
    commit_info: {
      version: Number(changed.version),
      file_name,
      file_size: log.size,
      timestamp: Date.now(),
      file_modification_timestamp: Math.floor(log.mtimeMs),
    },
    metadata: {
      schema: {
        columns: [
          { name: 'id', type_name: 'INT' },
          { name: 'card', type_name: 'STRING' },
          { name: 'code', type_name: 'STRING' },
        ],
      },
    },
  });
  for (const [i, [name, version]] of targets.entries()) {
    await assert.rejects(root.rowsPage(name, { ...version, page_token: before[i].next_page_token }), {
      status: 400,
    });
    const prior = await root.rowsPage(name, { ...version, limit: 1 });
    assert.deepEqual(prior.rows, [{ id: 1, card: 'private-1200', code: null }]);
    await root.setPolicy(name, {
      filter: { column: 'card', op: 'eq', value: 'private-9000' },
      masks: { card: { type: 'last4' } },
    });
    await assert.rejects(root.rowsPage(name, { ...version, page_token: prior.next_page_token }), {
      status: 400,
    });
    assert.deepEqual(await root.rows(name, version), [{ id: 2, card: '****9000', code: null }]);
  }
});

test('historical Delta values agree with native reads after nested schema changes and widening', async (t) => {
  const { root, settings } = await fixture(t);
  const path = join(settings.warehouse, 'widened');
  const field = (name, type) => ({ name, type, nullable: true, metadata: {} });
  const fields = [
    field('id', 'integer'),
    field('qty', 'decimal(8,2)'),
    field('day', 'date'),
    field('profile', { type: 'struct', fields: [field('name', 'string')] }),
    field('values', { type: 'array', elementType: 'integer', containsNull: true }),
  ];
  const original = await delta.createTable(
    path,
    { type: 'struct', fields },
    {
      columnMapping: 'id',
      rows: [{ id: 7, qty: '-1.20', day: '2025-01-01', profile: { name: 'sample' }, values: [1, null, 3] }],
    },
  );
  let current = await original.setProperties({ 'delta.enableTypeWidening': 'true' });
  current = await current.widenColumn('id', 'long');
  current = await current.widenColumn('qty', 'decimal(12,4)');
  current = await current.widenColumn('day', 'timestamp_ntz');
  current = await current.widenColumn(['values', 'element'], 'long');
  current = await current.renameColumn(['profile', 'name'], 'label');
  const registered = await root.create('tables', {
    ...table,
    storage_location: path,
    columns: fields.map(({ name }) => ({ name })),
  });
  const pinned = await root.rows(registered.full_name, { delta_version: original.version });
  assert.deepEqual(
    pinned,
    JSON.parse(JSON.stringify(await current.read(), (_, v) => (typeof v === 'bigint' ? String(v) : v))),
  );
  assert.deepEqual(pinned[0].values, ['1', null, '3']);
  assert.equal(pinned[0].qty, '-1.2000');
  assert.equal(pinned[0].day, '1735689600000000');
});
