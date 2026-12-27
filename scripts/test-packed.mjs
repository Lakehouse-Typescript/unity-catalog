import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';

const cwd = await mkdtemp(join(tmpdir(), 'unity-consumer-'));
const run = (bin, args) => execFileSync(bin, args, { cwd, stdio: 'inherit' });
try {
  const output = execFileSync('npm', ['pack', '--silent', '--pack-destination', cwd], { encoding: 'utf8' })
    .trim()
    .split('\n')
    .at(-1);
  await writeFile(join(cwd, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  run('npm', ['install', '--no-audit', '--no-fund', './' + output, 'typescript', '@types/node']);
  await writeFile(
    join(cwd, 'consumer.mts'),
    `
    import {createUnityCatalog, type TableInfo} from 'unity-catalog';
    import {UnityCatalogClient} from 'unity-catalog/client';
    import assert from 'node:assert/strict';
    await using app=await createUnityCatalog({authenticate:()=>null,readRows:()=>[{id:1},{id:2}]});
    const owner=app.as({id:'owner',admin:true});
    await owner.create('catalogs',{name:'test'});
    await owner.create('schemas',{catalog_name:'test',name:'db'});
    const table:TableInfo=await owner.create('tables',{catalog_name:'test',schema_name:'db',name:'orders',table_type:'MANAGED',data_source_format:'DELTA',columns:[{name:'id',type_name:'INT'}]});
    assert.equal(table.full_name,'test.db.orders');
    const first=await owner.rowsPage<{id:number}>(table.full_name,{limit:1});
    assert.ok(first.next_page_token);
    const rest=[];
    for await(const row of owner.iterateRows<{id:number}>(table.full_name,{page_token:first.next_page_token})) rest.push(row.id);
    assert.deepEqual(rest,[2]);
    const api=new UnityCatalogClient({endpoint:'http://localhost',fetch:(url,init)=>app.fetch(new Request(url,init))});
    await assert.rejects(api.list('catalogs'),{status:401});
  `,
  );
  run(join(cwd, 'node_modules/.bin/tsc'), [
    '--strict',
    '--target',
    'es2023',
    '--module',
    'nodenext',
    '--types',
    'node',
    'consumer.mts',
  ]);
  run(process.execPath, ['consumer.mjs']);
  run(process.execPath, ['node_modules/unity-catalog/examples/orders.mjs']);
  const token = randomUUID();
  const reader = randomUUID();
  await writeFile(join(cwd, 'users.json'), JSON.stringify({ [reader]: { id: 'analyst' } }), { mode: 0o600 });
  const cli = join(cwd, 'node_modules/.bin/unity-catalog');
  const child = spawn(cli, ['--port', '0', '--identities', 'users.json'], {
    cwd,
    env: { ...process.env, UC_TOKEN: token, UC_DATABASE: './cli.sqlite', UC_WAREHOUSE: './warehouse' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const closed = once(child, 'close');
  try {
    const lines = createInterface({ input: child.stdout });
    const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(15000) });
    const endpoint = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    assert.ok(endpoint);
    const path = endpoint + '/api/2.1/unity-catalog/catalogs';
    const create = (token) =>
      fetch(path, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'retail' }),
      });
    assert.equal((await create(reader)).status, 403);
    assert.equal((await create(token)).status, 200);
    assert.equal((await fetch(path)).status, 401);
  } finally {
    child.kill('SIGTERM');
    const [status] = await closed;
    assert.equal(status, 0);
  }
  assert.ok((await readFile(join(cwd, 'cli.sqlite'))).length > 0);
  console.log('Packed CLI, embedded consumer, client and example passed.');
} finally {
  await rm(cwd, { recursive: true, force: true });
}
