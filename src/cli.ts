#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createUnityCatalog, bearerTokens, awsCredentials, localRows, type Principal } from './index.js';
import { int, object } from './validate.js';

async function main() {
  const { values } = parseArgs({
    options: {
      identities: { type: 'string' },
      'local-rows': { type: 'boolean' },
      'iceberg-draft-ttl-ms': { type: 'string' },
      host: { type: 'string' },
      port: { type: 'string' },
      database: { type: 'string' },
      warehouse: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(`Usage: unity-catalog [options]

Start the catalog server with a token or an identity file.
  --host HOST               Listen address (default 127.0.0.1)
  --port PORT               HTTP port (default 8080)
  --database PATH           SQLite file or PostgreSQL URI (default ./catalog.sqlite)
  --warehouse PATH          Managed storage (default ./warehouse)
  --identities PATH         Read user identities from JSON
  --local-rows              Enable local row access
  --iceberg-draft-ttl-ms N  Draft lifetime in milliseconds (default 21600000)
  -h, --help                Show this help
  --version                 Print the installed version

Example:
  unity-catalog --identities users.json --port 8080

Set UC_TOKEN for the administrator, UC_DATABASE for a SQLite file or PostgreSQL URI,
UC_WAREHOUSE for managed storage, and UC_AWS_ROLE_ARN for optional STS sessions.`);
    return;
  }
  if (values.version) {
    const manifest = await readFile(new URL('../package.json', import.meta.url), 'utf8');
    console.log(JSON.parse(manifest).version);
    return;
  }
  const token = process.env.UC_TOKEN;
  const file = values.identities ?? process.env.UC_IDENTITIES_FILE;
  if (!token && !file) throw new Error('Set UC_TOKEN or supply an identity file');
  const identities = file
    ? (object(JSON.parse(await readFile(file, 'utf8')), 'identities') as Record<string, Principal>)
    : {};
  if (token && Object.hasOwn(identities, token)) throw new Error('Administrator token is already assigned');
  const authenticate = bearerTokens({
    ...identities,
    ...(token && { [token]: { id: 'admin', admin: true } }),
  });
  const port = int(values.port ?? process.env.UC_PORT ?? 8080, 'port', 0, 65535);
  const host = values.host ?? process.env.UC_HOST ?? '127.0.0.1';
  const warehouse = values.warehouse ?? process.env.UC_WAREHOUSE ?? './warehouse';
  const draftTtl = values['iceberg-draft-ttl-ms'] ?? process.env.UC_ICEBERG_DRAFT_TTL_MS;
  const app = await createUnityCatalog({
    ...(draftTtl !== undefined && { icebergDraftTtlMs: int(draftTtl, 'iceberg-draft-ttl-ms', 1) }),
    database: values.database ?? process.env.UC_DATABASE ?? './catalog.sqlite',
    warehouse: /^[a-z]+:\/\//i.test(warehouse) ? warehouse : resolve(warehouse),
    authenticate,
    ...(values['local-rows'] && { readRows: localRows(warehouse) }),
    ...(process.env.UC_CREDENTIAL_KEY && {
      credentialKey: Buffer.from(process.env.UC_CREDENTIAL_KEY, 'base64'),
    }),
    ...(process.env.UC_AWS_ROLE_ARN && {
      credentials: awsCredentials({ roleArn: process.env.UC_AWS_ROLE_ARN }),
    }),
    onError: (error) =>
      console.error('Catalog operation failed', error instanceof Error ? error.name : 'Error'),
  });
  try {
    const address = await app.listen(port, host);
    console.log(
      `Unity Catalog listening at http://${address.family === 'IPv6' ? '[' + address.address + ']' : address.address}:${address.port}`,
    );
    for (const signal of ['SIGTERM', 'SIGINT'])
      process.once(signal, () => {
        void app.close();
      });
  } catch (error) {
    await app.close();
    throw error;
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`unity-catalog: ${message.split('. To specify a positional argument')[0]}`);
  console.error('Run unity-catalog --help for usage.');
  process.exitCode = 1;
});
