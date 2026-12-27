import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { UnityCatalog } from 'iceberg-typescript/unity-catalog';
import { bearerTokens, createUnityCatalog } from '../dist/index.js';

const classpath = process.env.UC_JAVA_CLASSPATH;
if (!classpath) throw new Error('Set UC_JAVA_CLASSPATH to the Java Unity Catalog client and dependencies');
const token = randomUUID();
const warehouse = await mkdtemp(join(tmpdir(), 'unity-reference-'));
const app = await createUnityCatalog({
  authenticate: bearerTokens({ [token]: { id: 'test', admin: true } }),
  warehouse,
  onError: console.error,
});
try {
  const { port } = await app.listen();
  const endpoint = 'http://127.0.0.1:' + port;
  async function run(program, args) {
    const { stdout } = await promisify(execFile)(program, [...args, endpoint], {
      env: { ...process.env, UC_TEST_TOKEN: token },
    });
    process.stdout.write(stdout);
  }
  await run('java', ['-cp', classpath, 'test/reference/UnityCheck.java']);
  await run(process.env.PYTHON ?? 'python3', ['test/reference/iceberg.py']);
  const ice = await UnityCatalog.connect({
    workspaceUrl: endpoint,
    catalog: 'retail',
    allowLocalFileIO: true,
    credentials: { authHeaders: async () => [{ key: 'Authorization', value: 'Bearer ' + token }] },
  });
  assert.equal(await ice.countRows({ namespace: ['inventory'], name: 'stock' }), 2n);
  console.log('TypeScript reopened the PyIceberg snapshot.');
} finally {
  await app.close();
  await rm(warehouse, { recursive: true, force: true });
}
