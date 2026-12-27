import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { awsCredentials, createUnityCatalog } from '../dist/index.js';
import { fixture, admin, table, scope, grantRead, fakeCredentials } from './helpers.mjs';

test('AWS SDK sends prefix-limited AssumeRole requests to a local STS endpoint', async (t) => {
  const sent = [];
  const sts = createServer(async (req, res) => {
    let input = '';
    for await (const part of req) input += part;
    sent.push(new URLSearchParams(input));
    res.writeHead(200, { 'content-type': 'text/xml' });
    res.end(`<AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><AssumeRoleResult>
      <Credentials><AccessKeyId>session-id</AccessKeyId><SecretAccessKey>session-key</SecretAccessKey>
      <SessionToken>short-life</SessionToken><Expiration>${new Date(Date.now() + 900000).toISOString()}</Expiration></Credentials>
      </AssumeRoleResult><ResponseMetadata><RequestId>fixture</RequestId></ResponseMetadata></AssumeRoleResponse>`);
  });
  sts.listen(0, '127.0.0.1');
  await once(sts, 'listening');
  t.after(() => new Promise((ok) => sts.close(ok)));
  const env = {
    AWS_ACCESS_KEY_ID: 'example',
    AWS_SECRET_ACCESS_KEY: 'example',
    AWS_EC2_METADATA_DISABLED: 'true',
  };
  for (const [k, v] of Object.entries(env)) {
    const prev = process.env[k];
    process.env[k] = v;
    t.after(() => {
      if (prev === undefined) delete process.env[k];
      else process.env[k] = prev;
    });
  }
  const credentials = awsCredentials({
    region: 'us-east-1',
    endpoint: 'http://127.0.0.1:' + sts.address().port,
    durationSeconds: 900,
  });
  const { root, reader } = await fixture(t, { credentials });
  const role = { role_arn: 'arn:aws:iam::123456789012:role/catalog' };
  const cred = await root.create('credentials', { name: 'aws', purpose: 'STORAGE', aws_iam_role: role });
  await root.create('external-locations', { name: 'lake', credential_name: 'aws', url: 's3://demo/tables' });
  const e = await root.create('tables', table);
  await grantRead(root);
  const read = await reader.credentials({ table_id: e.table_id, operation: 'READ' });
  assert.equal(read.aws_temp_credentials.session_token, 'short-life');
  assert.ok(read.expiration_time > Date.now());
  assert.equal(sent[0].get('RoleArn'), role.role_arn);
  assert.equal(sent[0].get('ExternalId'), cred.aws_iam_role.external_id);
  const policy = JSON.parse(sent[0].get('Policy'));
  const access = policy.Statement.find((x) => Array.isArray(x.Action) && x.Action.includes('s3:GetObject'));
  assert.deepEqual(access.Action, ['s3:GetObject']);
  assert.deepEqual(access.Resource, ['arn:aws:s3:::demo/tables/orders/*']);
  await root.credentials({ table_id: e.table_id, operation: 'READ_WRITE' });
  assert.match(sent[1].get('Policy'), /PutObject/);
});
test('key-based credentials are encrypted, redacted, rotated and bound to their location', async (t) => {
  const values = [];
  const key = randomBytes(32);
  const { root, app, settings } = await fixture(t, {
    credentialKey: key,
    credentials: (c) => {
      values.push(c.secret);
      return fakeCredentials();
    },
  });
  const input = {
    name: 'store',
    purpose: 'STORAGE',
    s3_compatible_access_key: { access_key_id: 'sample', secret_access_key: 'private-value-one' },
  };
  const cred = await root.create('credentials', input);
  assert.deepEqual(cred.s3_compatible_access_key, { access_key_id: 'sample' });
  await root.create('external-locations', {
    name: 'lake',
    url: 's3://demo/tables',
    endpoint: 'https://storage.example',
    credential_name: 'store',
  });
  const e = await root.create('tables', table);
  const request = { table_id: e.table_id, operation: 'READ' };
  await root.credentials(request);
  assert.deepEqual(values, [{ secret_access_key: 'private-value-one' }]);
  await root.update('credentials', 'store', {
    s3_compatible_access_key: { access_key_id: 'sample', secret_access_key: 'private-value-two' },
  });
  await root.credentials(request);
  assert.equal(values[1].secret_access_key, 'private-value-two');
  assert.doesNotMatch(JSON.stringify(await root.list('credentials')), /private-value/);
  await app.close();
  if (!process.env.UC_TEST_DATABASE)
    assert.equal((await readFile(settings.database)).includes('private-value'), false);
  const wrong = await createUnityCatalog({ ...settings, credentialKey: randomBytes(32) });
  await assert.rejects(wrong.as(admin).credentials(request), { status: 503 });
  await wrong.close();
  const good = await createUnityCatalog(settings);
  t.after(() => good.close());
  const owner = good.as(admin);
  await owner.credentials(request);
  assert.equal(values[2].secret_access_key, 'private-value-two');
  await owner.drop('credentials', 'store', { force: true });
  await assert.rejects(owner.credentials(request), { status: 403 });
  await owner.create('credentials', input);
  await owner.update('external-locations', 'lake', { credential_name: 'store' });
  await owner.credentials(request);
  assert.equal(values[3].secret_access_key, 'private-value-one');
  const google = await owner.create('credentials', {
    name: 'google',
    purpose: 'STORAGE',
    gcp_service_account_key: {
      email: 'service@example.com',
      private_key_id: 'id',
      private_key: 'private-value-gcp',
    },
  });
  assert.equal(google.gcp_service_account_key.private_key, undefined);
  await owner.create('external-locations', {
    name: 'gcs',
    credential_name: 'google',
    url: 'gs://demo/exports',
  });
  await owner.credentials({ url: 'gs://demo/exports/raw', operation: 'PATH_READ' });
  assert.deepEqual(values.at(-1), { private_key: 'private-value-gcp' });
});
test('model version credentials follow publication status and privileges', async (t) => {
  const { root, reader } = await fixture(t, { credentials: fakeCredentials });
  await root.create('models', { ...scope, name: 'model' });
  const model = { ...scope, model_name: 'model' };
  const v = await root.createVersion({ ...model, source: 'runs:/1' });
  const read = { ...model, version: 1, operation: 'READ_MODEL_VERSION' };
  const write = { ...read, operation: 'READ_WRITE_MODEL_VERSION' };
  await assert.rejects(root.credentials(read), { status: 403 });
  assert.equal((await root.credentials(write)).url, v.storage_location);
  await root.finalizeVersion('main.sales.model', 1);
  await assert.rejects(root.credentials(write), { status: 403 });
  await assert.rejects(reader.credentials(read), { status: 403 });
  await root.grant('catalog', 'main', [{ principal: 'vera', add: ['USE CATALOG', 'USE SCHEMA', 'EXECUTE'] }]);
  assert.equal((await reader.credentials(read)).url, v.storage_location);
});
