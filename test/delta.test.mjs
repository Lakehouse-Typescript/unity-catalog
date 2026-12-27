import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { fixture, table, grantRead, admin } from './helpers.mjs';
import { apiPath, createUnityCatalog } from '../dist/index.js';

const path = 'delta/preview/commits';
const commit = (version, file_name = version + '.json') => ({
  version,
  file_name,
  file_size: 12,
  timestamp: Date.now(),
  file_modification_timestamp: Date.now(),
});
function getBody(url, body) {
  const json = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: 'GET',
        headers: {
          authorization: 'Bearer root',
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(json),
        },
      },
      async (res) => {
        let raw = '';
        for await (const piece of res) raw += piece;
        resolve(JSON.parse(raw));
      },
    );
    req.on('error', reject);
    req.end(json);
  });
}
test('coordinated Delta commits support replay, ranges, metadata, UniForm and backfill', async (t) => {
  const { root, reader, endpoint } = await fixture(t);
  const e = await root.create('tables', table);
  await grantRead(root);
  const target = { table_id: e.table_id, table_uri: e.storage_location };
  const write = (fields) => root.request('POST', path, { ...target, ...fields });
  const read = (range) => root.request('GET', path, undefined, { ...target, start_version: 0, ...range });
  assert.deepEqual(await read(), { latest_table_version: -1, commits: [] });
  await assert.rejects(reader.request('POST', path, { ...target, commit_info: commit(1) }), { status: 403 });
  const first = commit(1);
  await write({
    commit_info: first,
    metadata: {
      description: 'Orders',
      schema: { columns: [{ name: 'id', type_name: 'INT' }] },
      properties: { properties: { tier: 'gold' } },
    },
  });
  await write({ commit_info: first });
  assert.equal((await root.get('tables', e.full_name)).properties.tier, 'gold');
  await assert.rejects(write({ commit_info: commit(1, 'different.json') }), { status: 409 });
  await assert.rejects(write({ commit_info: commit(3) }), { status: 400 });
  const converted = {
    converted_delta_version: 2,
    converted_delta_timestamp: new Date().toISOString(),
    metadata_location: table.storage_location + '/metadata/v2.metadata.json',
  };
  await write({ commit_info: commit(2), uniform: { iceberg: converted } });
  const result = await getBody(endpoint + apiPath + '/' + path, {
    ...target,
    start_version: 1,
    end_version: 1,
  });
  assert.deepEqual(result, { commits: [first], latest_table_version: 2 });
  assert.equal((await root.get('tables', e.full_name)).metadata_location, converted.metadata_location);
  await assert.rejects(
    write({
      commit_info: commit(3),
      uniform: { iceberg: { ...converted, converted_delta_version: 3, base_converted_delta_version: 1 } },
    }),
    { status: 409 },
  );
  await assert.rejects(write({ latest_backfilled_version: 3 }), { status: 400 });
  await write({ latest_backfilled_version: 1 });
  assert.deepEqual(
    (await read()).commits.map((c) => c.version),
    [2],
  );
  await assert.rejects(write({ table_uri: 's3://demo/other', commit_info: commit(3) }), { status: 400 });
  await write({ latest_backfilled_version: 2 });
  assert.deepEqual(await read(), { commits: [], latest_table_version: 2 });
});

test('Delta retries remain idempotent after backfill and restart, including combined requests', async (t) => {
  const { root, app, settings } = await fixture(t);
  const e = await root.create('tables', table);
  const target = { table_id: e.table_id, table_uri: e.storage_location };
  const first = { ...target, commit_info: commit(1) };
  const second = { ...target, commit_info: commit(2), latest_backfilled_version: 2 };
  await root.request('POST', path, first);
  await root.request('POST', path, { ...target, latest_backfilled_version: 1 });
  await root.request('POST', path, second);
  await app.close();
  const reopened = await createUnityCatalog(settings);
  t.after(() => reopened.close());
  const api = reopened.as(admin);
  const before = await api.get('tables', e.full_name);
  for (const request of [first, second]) {
    assert.deepEqual(await api.request('POST', path, request), {});
    await assert.rejects(
      api.request('POST', path, {
        ...request,
        commit_info: commit(request.commit_info.version, 'another.json'),
      }),
      { status: 409 },
    );
  }
  assert.deepEqual(await api.get('tables', e.full_name), before);
  assert.deepEqual(await api.request('GET', path, undefined, { ...target, start_version: 0 }), {
    commits: [],
    latest_table_version: 2,
  });
  const history = await api.request('GET', 'lineage', undefined, { dataset: e.full_name });
  assert.equal(history.events.filter((v) => v.job.name === 'table.commit').length, 2);
});

test('version-one catalogs upgrade existing locations and pending Delta commits atomically', async (t) => {
  const { root, app, settings } = await fixture(t);
  const e = await root.create('tables', table);
  const target = { table_id: e.table_id, table_uri: e.storage_location };
  const first = { ...target, commit_info: commit(1) };
  await root.request('POST', path, first);
  await app.close();
  const { openDatabase } = await import('../dist/database.js');
  const db = await openDatabase(settings.database);
  try {
    await db.transaction(true, async (sql) => {
      await sql.run('DROP TABLE uc_location_prefixes');
      await sql.run('DROP TABLE uc_delta_receipts');
      await sql.run("UPDATE uc_meta SET value='1' WHERE key='schema_version'");
    });
  } finally {
    await db.close();
  }
  const reopened = await createUnityCatalog(settings);
  t.after(() => reopened.close());
  const api = reopened.as(admin);
  await assert.rejects(
    api.create('tables', { ...table, name: 'nested', storage_location: table.storage_location + '/nested' }),
    { status: 409 },
  );
  await api.request('POST', path, { ...target, latest_backfilled_version: 1 });
  assert.deepEqual(await api.request('POST', path, first), {});
  await assert.rejects(api.request('POST', path, { ...target, commit_info: commit(1, 'different.json') }), {
    status: 409,
  });
});
