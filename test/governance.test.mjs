import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, table, grantRead, fakeCredentials, scope } from './helpers.mjs';
import { createHash } from 'node:crypto';
const full = 'main.sales.orders';

test('nested role membership, inheritance, usage and permission updates are transactional', async (t) => {
  const { root, reader } = await fixture(t);
  await root.create('tables', table);
  await root.createRole('team', ['group:finance']);
  await root.createRole('analysts', ['role:team']);
  await assert.rejects(root.updateRole('team', { add: ['role:analysts'] }), { status: 400 });
  await assert.rejects(reader.createRole('admin'), { status: 403 });
  const p = 'role:analysts';
  await root.grant('schema', 'main.sales', [{ principal: p, add: ['SELECT', 'USE SCHEMA'] }]);
  await assert.rejects(reader.get('tables', full), { status: 403 });
  await root.grant('catalog', 'main', [{ principal: p, add: ['USE CATALOG'] }]);
  assert.equal((await reader.get('tables', full)).full_name, full);
  await assert.rejects(reader.grant('table', full, [{ principal: 'vera', add: ['MANAGE'] }]), {
    status: 403,
  });
  await assert.rejects(
    root.grant('table', full, [
      { principal: p, add: ['MODIFY'] },
      { principal: 'vera', add: ['CREATE CATALOG'] },
    ]),
    { status: 400 },
  );
  assert.deepEqual((await root.permissions('table', full)).privilege_assignments, []);
  await root.updateRole('team', { remove: ['group:finance'] });
  await assert.rejects(reader.get('tables', full), { status: 403 });
  await root.updateRole('team', { add: ['vera'] });
  assert.equal((await reader.list('tables', scope)).tables.length, 1);
  await root.request('DELETE', 'roles/analysts');
  await root.createRole('analysts', ['vera']);
  await assert.rejects(reader.get('tables', full), { status: 403 });
});
test('policy filters run before projection, column masks, row limits and file access', async (t) => {
  let issued = 0;
  const data = [
    { id: 1, region: 'us', card: '123456781234' },
    { id: 2, region: 'eu', card: '111122223333', hidden: 'discard' },
    { id: 3, region: 'eu', card: null },
  ];
  const { app, root, reader } = await fixture(t, {
    readRows: () => data,
    credentials: () => {
      issued++;
      return fakeCredentials();
    },
  });
  const e = await root.create('tables', { ...table, data_source_format: 'PARQUET' });
  await grantRead(root);
  await root.setPolicy(full, {
    filter: {
      all: [
        { column: 'region', op: 'eq', attribute: 'region' },
        {
          any: [
            { column: 'id', op: 'in', values: [1, 2] },
            { column: 'id', op: 'ge', value: 3 },
          ],
        },
      ],
    },
    masks: { card: { type: 'last4' }, region: { type: 'null' } },
    exempt: ['owner'],
  });
  assert.deepEqual(await reader.rows(full, { limit: 1 }), [{ id: 2, region: null, card: '****3333' }]);
  assert.deepEqual(await reader.rows(full), [
    { id: 2, region: null, card: '****3333' },
    { id: 3, region: null, card: null },
  ]);
  assert.deepEqual(await app.as({ id: 'vera' }).rows(full), []);
  assert.equal((await root.rows(full))[1].card, data[1].card);
  assert.equal((await root.rows(full))[1].hidden, undefined);
  await assert.rejects(reader.credentials({ table_id: e.table_id, operation: 'READ' }), { status: 403 });
  assert.equal(issued, 0);
  await assert.rejects(reader.setPolicy(full, null), { status: 403 });
  await assert.rejects(root.update('tables', full, { columns: [{ name: 'card' }] }), { status: 400 });
  await assert.rejects(root.setPolicy(full, { filter: { column: 'id', op: 'bogus', value: 2 } }), {
    status: 400,
  });
  await assert.rejects(root.setPolicy(full, { masks: { card: { type: 'unknown' } } }), { status: 400 });
  await root.setPolicy(full, {
    filter: { column: 'card', op: 'is_not_null' },
    masks: { card: { type: 'sha256' } },
  });
  assert.equal((await reader.rows(full))[0].card, createHash('sha256').update(data[0].card).digest('hex'));
  await root.setPolicy(full, null);
  await reader.credentials({ table_id: e.table_id, operation: 'READ' });
  assert.equal(issued, 1);
  await root.grant('table', full, [{ principal: 'vera', remove: ['SELECT'] }]);
  await assert.rejects(reader.rows(full), { status: 403 });
  await assert.rejects(reader.credentials({ table_id: e.table_id, operation: 'READ' }), { status: 403 });
  const audit = await root.request('GET', 'audit', undefined, { target: full });
  assert.ok(audit.events.some((e) => e.principal === 'vera' && e.action === 'credentials.READ'));
  assert.doesNotMatch(JSON.stringify(audit), /session_token|secret_access_key/);
  await assert.rejects(reader.request('GET', 'audit'), { status: 403 });
});
test('role credentials are resolved by stable ID and path access stays outside governed data', async (t) => {
  const issued = [];
  const { root, reader } = await fixture(t, {
    credentials: (c) => {
      issued.push(c);
      return fakeCredentials();
    },
  });
  const role = await root.create('credentials', {
    name: 'aws',
    purpose: 'STORAGE',
    aws_iam_role: { role_arn: 'arn:aws:iam::123456789012:role/analytics' },
  });
  const ext = await root.create('external-locations', {
    name: 'data',
    url: 's3://demo/tables',
    credential_name: 'aws',
  });
  assert.equal(ext.credential_id, role.id);
  await root.update('credentials', 'aws', { new_name: 'lake' });
  assert.equal((await root.get('external-locations', 'data')).credential_name, 'lake');
  const tableInfo = await root.create('tables', table);
  await grantRead(root);
  await root.grant('external_location', 'data', [{ principal: 'vera', add: ['READ FILES'] }]);
  await reader.credentials({ table_id: tableInfo.table_id, operation: 'READ' });
  assert.equal(issued[0].credential.id, role.id);
  assert.equal(issued[0].write, false);
  await assert.rejects(root.drop('credentials', 'lake'), { status: 409 });
  await assert.rejects(root.drop('external-locations', 'data'), { status: 409 });
  await assert.rejects(
    root.create('volumes', {
      ...scope,
      name: 'conflict',
      volume_type: 'EXTERNAL',
      storage_location: table.storage_location + '/child',
    }),
    { status: 409 },
  );
  await root.setPolicy(full, { masks: { card: { type: 'null' } } });
  for (const url of ['s3://demo/tables', table.storage_location, table.storage_location + '/data']) {
    await assert.rejects(reader.credentials({ url, operation: 'PATH_READ' }), { status: 409 });
  }
  await assert.rejects(reader.credentials({ url: 's3://demo/tables2', operation: 'PATH_READ' }), {
    status: 403,
  });
  await assert.rejects(reader.credentials({ url: 's3://demo/tables/tmp', operation: 'PATH_READ_WRITE' }), {
    status: 403,
  });
  await reader.credentials({ url: 's3://demo/tables/tmp', operation: 'PATH_READ' });
  assert.equal(issued.length, 2);
});
test('credential providers fail closed, redact errors and allow only valid operations', async (t) => {
  let mode = 0;
  const { root } = await fixture(t, {
    credentials: () => {
      if (!mode) throw new Error('private provider detail');
      if (mode === 1) return { ...fakeCredentials(), expiration_time: Date.now() - 1 };
      if (mode === 2)
        return {
          expiration_time: Date.now() + 60000,
          azure_user_delegation_sas: { sas_token: 'token' },
          extra: 'ignore',
        };
      return { expiration_time: Date.now() + 60000, gcp_oauth_token: { oauth_token: 'oauth' } };
    },
  });
  const e = await root.create('tables', table);
  const read = () => root.credentials({ table_id: e.table_id, operation: 'READ' });
  await assert.rejects(read(), { status: 503, message: 'Temporary credentials unavailable' });
  mode++;
  await assert.rejects(read(), { status: 503 });
  mode++;
  assert.equal((await read()).azure_user_delegation_sas.sas_token, 'token');
  assert.equal((await read()).extra, undefined);
  mode++;
  assert.equal((await read()).gcp_oauth_token.oauth_token, 'oauth');
  await assert.rejects(root.credentials({ table_id: e.table_id, operation: 'OTHER' }), { status: 400 });
});

test('row pages count only matching rows and preserve masks through the last page', async (t) => {
  const count = 12001;
  const { root, reader, app } = await fixture(t, {
    readRows: function* () {
      for (let id = 0; id < count; id++) {
        yield { id: -1, region: 'us', card: 'hidden' };
        yield { id, region: 'eu', card: '0123456789' };
      }
    },
  });
  await root.create('tables', table);
  await grantRead(root);
  await root.setPolicy(full, {
    filter: { column: 'region', op: 'eq', attribute: 'region' },
    masks: { card: { type: 'last4' } },
  });
  assert.equal((await reader.rows(full)).length, 1000);
  const first = await reader.rowsPage(full, { limit: 10000 });
  assert.equal(first.rows.length, 10000);
  assert.ok(first.next_page_token);
  const options = { limit: 2001, page_token: first.next_page_token };
  const last = await reader.rowsPage(full, options);
  assert.equal(last.rows.length, 2001);
  assert.equal(last.next_page_token, undefined);
  assert.deepEqual(last.rows[0], { id: 10000, region: 'eu', card: '****6789' });
  const ids = [];
  for await (const row of reader.iterateRows(full, { limit: 4000 })) {
    assert.equal(row.card, '****6789');
    ids.push(row.id);
  }
  assert.deepEqual(
    ids,
    Array.from({ length: count }, (_, n) => n),
  );
  await assert.rejects(root.rowsPage(full, options), { status: 400 });
  await assert.rejects(
    app.as({ id: 'vera', groups: ['finance'], attributes: { region: 'us' } }).rowsPage(full, options),
    { status: 400 },
  );
  await assert.rejects(reader.rowsPage(full, { page_token: 'bad' }), { status: 400 });
  await root.setPolicy(full, { masks: { card: { type: 'null' } } });
  await assert.rejects(reader.rowsPage(full, options), { status: 400 });
  const page = await reader.rowsPage(full, { limit: 1 });
  await root.grant('table', full, [{ principal: 'vera', remove: ['SELECT'] }]);
  await assert.rejects(reader.rowsPage(full, { page_token: page.next_page_token }), { status: 403 });
});

test('row pages skip projection for filtered rows, replayed matches and lookahead', async (t) => {
  const projected = [];
  const { root, reader } = await fixture(t, {
    readRows: function* () {
      for (let id = 0; id < 6; id++) {
        yield {
          id,
          region: id % 2 ? 'eu' : 'us',
          get card() {
            projected.push(id);
            return 'private-000' + id;
          },
        };
      }
    },
  });
  await root.create('tables', table);
  await grantRead(root);
  await root.setPolicy(full, {
    filter: { column: 'region', op: 'eq', attribute: 'region' },
    masks: { card: { type: 'last4' } },
  });
  const first = await reader.rowsPage(full, { limit: 1 });
  assert.deepEqual(first.rows, [{ id: 1, region: 'eu', card: '****0001' }]);
  assert.deepEqual(projected, [1]);
  const last = await reader.rowsPage(full, { page_token: first.next_page_token, limit: 2 });
  assert.deepEqual(last.rows, [
    { id: 3, region: 'eu', card: '****0003' },
    { id: 5, region: 'eu', card: '****0005' },
  ]);
  assert.equal(last.next_page_token, undefined);
  assert.deepEqual(projected, [1, 3, 5]);
});

test('governed scans stop on cancellation and changing source revisions', async (t) => {
  let version = 'one';
  const { root } = await fixture(t, {
    readRows: (_, signal, context) => {
      signal.throwIfAborted();
      context.setSnapshot(version);
      return [{ id: 1 }, { id: 2 }, { id: 3 }];
    },
  });
  await root.create('tables', table);
  const first = await root.rowsPage(full, { limit: 1 });
  version = 'two';
  await assert.rejects(root.rowsPage(full, { page_token: first.next_page_token }), {
    status: 409,
    code: 'STALE_PAGE_TOKEN',
  });
  const controller = new AbortController();
  const iterator = root.iterateRows(full, { limit: 2, signal: controller.signal });
  assert.equal((await iterator.next()).value.id, 1);
  controller.abort();
  await assert.rejects(iterator.next(), { name: 'AbortError' });
});

test('bounded array reads stop the source at the requested limit', async (t) => {
  let fetched = 0;
  const { root } = await fixture(t, {
    readRows: function* () {
      for (let id = 0; id < 3; id++) {
        fetched++;
        yield { id };
      }
    },
  });
  await root.create('tables', table);
  assert.equal((await root.rows(full, { limit: 1 })).length, 1);
  assert.equal(fetched, 1);
});

test('iterateRows visits each source row exactly once across 100 governed pages', async (t) => {
  let opens = 0;
  let visited = 0;
  let closed = 0;
  const { root, reader } = await fixture(t, {
    readRows: function* (_, signal, ctx) {
      opens++;
      ctx.setSnapshot('v1');
      try {
        for (let id = 0; id < 10000; id++) {
          signal.throwIfAborted();
          visited++;
          yield { id, region: 'eu', card: 'private-0123' };
        }
      } finally {
        closed++;
      }
    },
  });
  await root.create('tables', table);
  await grantRead(root);
  await root.setPolicy(full, {
    filter: { column: 'region', op: 'eq', attribute: 'region' },
    masks: { card: { type: 'last4' } },
  });
  let count = 0;
  for await (const row of reader.iterateRows(full, { limit: 100 })) {
    assert.equal(row.id, count++);
    assert.equal(row.card, '****0123');
  }
  assert.deepEqual({ count, opens, visited, closed }, { count: 10000, opens: 1, visited: 10000, closed: 1 });
});

test('retained scans release the source on break, abort, policy changes and revoked grants', async (t) => {
  let closed = 0;
  const { root, reader } = await fixture(t, {
    readRows: async function* () {
      try {
        for (let id = 0; id < 10; id++) yield { id, region: 'eu', card: 'private-0123' };
      } finally {
        closed++;
      }
    },
  });
  await root.create('tables', table);
  await grantRead(root);
  const early = reader.iterateRows(full, { limit: 1 });
  assert.equal((await early.next()).value.id, 0);
  await early.return();
  assert.equal(closed, 1);
  const controller = new AbortController();
  const aborted = reader.iterateRows(full, { limit: 1, signal: controller.signal });
  await aborted.next();
  controller.abort();
  await assert.rejects(aborted.next(), { name: 'AbortError' });
  assert.equal(closed, 2);
  const changed = reader.iterateRows(full, { limit: 1 });
  await changed.next();
  await root.setPolicy(full, { masks: { card: { type: 'null' } } });
  await assert.rejects(changed.next(), { status: 400 });
  assert.equal(closed, 3);
  const revoked = reader.iterateRows(full, { limit: 1 });
  assert.equal((await revoked.next()).value.card, null);
  await root.grant('table', full, [{ principal: 'vera', remove: ['SELECT'] }]);
  await assert.rejects(revoked.next(), { status: 403 });
  assert.equal(closed, 4);
});

test('resume tokens survive a released scan and still check the source revision', async (t) => {
  let revision = 'v1';
  let closed = 0;
  const { root, reader } = await fixture(t, {
    readRows: function* (_, __, ctx) {
      ctx.setSnapshot(revision);
      try {
        for (let id = 0; id < 6; id++) yield { id, region: id % 2 ? 'eu' : 'us' };
      } finally {
        closed++;
      }
    },
  });
  await root.create('tables', table);
  await grantRead(root);
  await root.setPolicy(full, { filter: { column: 'region', op: 'eq', attribute: 'region' } });
  const path = 'tables/' + full + '/rows';
  const page = await reader.request('GET', path, undefined, { retain_scan: true, limit: 1 });
  assert.ok(page.scan_id);
  assert.equal(page.rows[0].id, 1);
  assert.equal(closed, 0);
  const options = { retain_scan: true, limit: 1, scan_id: page.scan_id, page_token: page.next_page_token };
  await assert.rejects(root.request('GET', path, undefined, options), { status: 400 });
  await assert.rejects(root.request('POST', path + '/close', { scan_id: page.scan_id }), { status: 400 });
  assert.equal(closed, 0);
  await reader.request('POST', path + '/close', { scan_id: page.scan_id });
  assert.equal(closed, 1);
  const resumed = await reader.request('GET', path, undefined, { ...options, limit: 2 });
  assert.deepEqual(
    resumed.rows.map((r) => r.id),
    [3, 5],
  );
  assert.equal(resumed.next_page_token, undefined);
  assert.equal(closed, 2);
  revision = 'v2';
  await assert.rejects(reader.request('GET', path, undefined, options), { code: 'STALE_PAGE_TOKEN' });
});

test('a reader that reports a changed revision in an active scan stops the next page', async (t) => {
  const { root } = await fixture(t, {
    readRows: function* (_, __, ctx) {
      ctx.setSnapshot('one');
      yield { id: 1 };
      yield { id: 2 };
      ctx.setSnapshot('two');
      yield { id: 3 };
    },
  });
  await root.create('tables', table);
  const rows = root.iterateRows(full, { limit: 1 });
  assert.equal((await rows.next()).value.id, 1);
  await assert.rejects(rows.next(), { code: 'STALE_PAGE_TOKEN' });
});

test('a historical scan requires one exact source selector and confirmation from its reader', async (t) => {
  const calls = [];
  const { root } = await fixture(t, {
    readRows: (_, __, context) => {
      const version = context.requestedVersion;
      calls.push(version);
      if (version === 0n) return [];
      if (version === 1n) return [{ id: 1 }];
      if (version === 2n) context.setSnapshot('latest');
      context.setSnapshot('version-' + version, version === 3n ? 4n : version);
      return [{ id: String(version) }];
    },
  });
  await root.create('tables', table);
  for (const options of [
    { delta_version: -1 },
    { delta_version: '0.5' },
    { delta_version: '' },
    { delta_version: 9007199254740992 },
    { delta_version: '9223372036854775808' },
    { iceberg_snapshot_id: 1 },
    { delta_version: 1, iceberg_snapshot_id: 1 },
  ]) {
    await assert.rejects(root.rows(full, options), { status: 400 });
  }
  assert.deepEqual(calls, []);
  for (const delta_version of [0, 1, 2])
    await assert.rejects(root.rows(full, { delta_version }), { status: 501 });
  await assert.rejects(root.rows(full, { delta_version: 3 }), { code: 'STALE_PAGE_TOKEN' });
  const [row] = await root.rows(full, { delta_version: '9007199254740993' });
  assert.equal(row.id, '9007199254740993');
  assert.deepEqual(calls, [0n, 1n, 2n, 3n, 9007199254740993n]);
});
