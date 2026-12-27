import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { randomUUID } from 'node:crypto';
import Ajv from 'ajv';
import { parse } from 'yaml';
import { apiPath, bearerTokens, createUnityCatalog } from '../dist/index.js';

const url = 'https://raw.githubusercontent.com/unitycatalog/unitycatalog/main/api/all.yaml';
async function source() {
  if (process.env.UC_OPENAPI) return readFile(process.env.UC_OPENAPI, 'utf8');
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error('OpenAPI download failed with HTTP ' + response.status);
  return response.text();
}
const spec = parse(await source());
const ajv = new Ajv({ strict: false, validateFormats: false, allErrors: true });
ajv.addSchema({ components: spec.components }, 'unity');
function check(schema, value, where) {
  if (!schema?.$ref) return;
  const validate = ajv.getSchema('unity' + schema.$ref);
  assert.ok(validate, 'Expected ' + schema.$ref);
  assert.ok(validate(value), where + ' ' + ajv.errorsText(validate.errors));
}
const pending = new Set();
for (const [path, item] of Object.entries(spec.paths)) {
  for (const [method, entry] of Object.entries(item)) if (entry.operationId) pending.add(method + ' ' + path);
}
const total = pending.size;
const token = randomUUID();
const server = await createUnityCatalog({
  authenticate: bearerTokens({ [token]: { id: 'owner', admin: true } }),
  credentials: () => ({
    expiration_time: Date.now() + 60000,
    gcp_oauth_token: { oauth_token: 'contract-fixture' },
  }),
});
try {
  const { port } = await server.listen();
  async function call(method, template, path, body, query = {}) {
    const op = spec.paths[template][method];
    const where = method + ' ' + template;
    if (body) check(op.requestBody?.content?.['application/json']?.schema, body, 'request ' + where);
    const encoded = body ? JSON.stringify(body) : '';
    const endpoint = 'http://127.0.0.1:' + port + apiPath + path + '?' + new URLSearchParams(query);
    const result = await new Promise((ok, fail) => {
      const req = request(
        endpoint,
        {
          method: method.toUpperCase(),
          headers: {
            authorization: 'Bearer ' + token,
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(encoded),
          },
        },
        async (res) => {
          let raw = '';
          for await (const chunk of res) raw += chunk;
          ok({ code: res.statusCode, raw });
        },
      );
      req.on('error', fail);
      req.end(encoded);
    });
    assert.equal(result.code, 200, where + ' returned ' + result.raw);
    const value = JSON.parse(result.raw);
    check(op.responses[200].content?.['application/json']?.schema, value, 'response ' + where);
    pending.delete(where);
    return value;
  }
  const run = (method, path, body) => call(method, path, path, body);
  const scope = { catalog_name: 'retail', schema_name: 'stock' };
  const table = {
    ...scope,
    name: 'items',
    table_type: 'EXTERNAL',
    data_source_format: 'DELTA',
    storage_location: 's3://demo/data/items',
    columns: [{ name: 'id', type_name: 'INT', position: 0 }],
  };
  const cleanup = [];
  async function resource(collection, key, body, query = {}, patch = { comment: 'Verified' }) {
    const base = '/' + collection;
    const item = Object.keys(spec.paths).find(
      (path) => path.startsWith(base + '/{') && path.split('/').length === 3,
    );
    const path = base + '/' + key;
    const created = await run('post', base, body);
    await call('get', base, base, undefined, query);
    await call('get', item, path);
    const updated = await call('patch', item, path, patch);
    if (collection === 'tables') assert.deepEqual(updated.columns, created.columns);
    cleanup.unshift(() => call('delete', item, path));
    return created;
  }
  await run('get', '/metastore_summary');
  await resource('credentials', 'aws', {
    name: 'aws',
    purpose: 'STORAGE',
    aws_iam_role: { role_arn: 'arn:aws:iam::123456789012:role/catalog' },
  });
  await resource('external-locations', 'data', {
    name: 'data',
    url: 's3://demo/data',
    credential_name: 'aws',
  });
  await resource('catalogs', 'retail', { name: 'retail' });
  await resource(
    'schemas',
    'retail.stock',
    { name: 'stock', catalog_name: 'retail' },
    { catalog_name: 'retail' },
  );
  const asset = await resource('tables', 'retail.stock.items', table, scope, { properties: {}, columns: [] });
  await call('get', '/tables/{full_name}/exists', '/tables/retail.stock.items/exists');
  const staged = await run('post', '/staging-tables', { ...scope, name: 'staged' });
  const vol = await resource(
    'volumes',
    'retail.stock.files',
    { ...scope, name: 'files', volume_type: 'MANAGED' },
    scope,
  );
  await resource(
    'functions',
    'retail.stock.one',
    {
      function_info: {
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
      },
    },
    scope,
    { owner: 'owner' },
  );
  const full = 'retail.stock.forecast';
  await resource('models', full, { ...scope, name: 'forecast' }, scope);
  const version = { ...scope, model_name: 'forecast' };
  await run('post', '/models/versions', { ...version, source: 'runs:/model' });
  const versions = '/models/{full_name}/versions';
  const path = '/models/' + full + '/versions';
  const item = versions + '/{version}';
  await call('get', versions, path);
  await call('get', item, path + '/1');
  await call('patch', item, path + '/1', { comment: 'Forecast' });
  await call('patch', item + '/finalize', path + '/1/finalize', { full_name: full, version: 1 });
  await run('post', '/temporary-table-credentials', { table_id: asset.table_id, operation: 'READ' });
  await run('post', '/temporary-volume-credentials', { volume_id: vol.volume_id, operation: 'READ_VOLUME' });
  await run('post', '/temporary-model-version-credentials', {
    ...version,
    version: 1,
    operation: 'READ_MODEL_VERSION',
  });
  await run('post', '/temporary-path-credentials', { url: 's3://demo/data/exports', operation: 'PATH_READ' });
  await call('delete', item, path + '/1');
  const grants = ['/permissions/{securable_type}/{full_name}', '/permissions/table/retail.stock.items'];
  await call('patch', ...grants, { changes: [{ principal: 'reader', add: ['SELECT'], remove: [] }] });
  await call('get', ...grants);
  const target = { table_id: asset.table_id, table_uri: table.storage_location };
  await run('post', '/delta/preview/commits', {
    ...target,
    commit_info: {
      file_name: 'v1.json',
      version: 1,
      timestamp: Date.now(),
      file_modification_timestamp: Date.now(),
      file_size: 20,
    },
  });
  await run('get', '/delta/preview/commits', { ...target, start_version: 0 });
  await server.as({ id: 'owner', admin: true }).request('DELETE', 'staging-tables/' + staged.id);
  for (const drop of cleanup) await drop();
  assert.deepEqual([...pending], []);
  console.log(`Verified ${total} operations against the Unity Catalog OpenAPI schemas.`);
} finally {
  await server.close();
}
