# Unity Catalog — Lakehouse metadata and access control

Run a lakehouse catalog in Node.js or embed it in a TypeScript application. Delta, Iceberg, MLflow and the TypeScript client share one hierarchy of catalogs, schemas and objects. Store the metastore in SQLite or PostgreSQL.

Node.js 22.15+ · [Quick start](#quick-start) · [Guides](#guides) · [Server](#run-a-server) · [Embedded catalog](#embed-the-catalog) · [Development](#development) · [License](#license)

- Register external tables and volumes, allocate managed storage, and publish model versions.
- Grant privileges to users, groups and nested roles. [Page through filtered and masked rows](docs/governance.md#read-a-page-or-scan-every-row) with the TypeScript client.
- Discover assets by table and column tags. Record changes in the audit log and exchange OpenLineage events.
- Serve the [Unity Catalog REST API](https://github.com/unitycatalog/unitycatalog/blob/main/api/all.yaml) and an [Iceberg REST endpoint](https://docs.databricks.com/aws/en/external-access/iceberg).

## Quick start

From the project directory, run the example.

```sh
npm ci
npm run example
```

The [orders example](examples/orders.mjs) writes two orders to an Iceberg table, grants an analyst access and reads the result over HTTP. The analyst sees one order in their region and the final four account digits.

```js
[ { order_id: 101, region: 'eu', account: '****2307' } ]
```

To see how the policy works, change the reader’s `attributes.region` from `'eu'` to `'us'` in the example and run it again. The same request returns order 102 with account `****1099`. The row filter follows the reader’s region, and the account mask applies in both regions.

## Run a server

```sh
npm run build
export UC_TOKEN="$(openssl rand -hex 32)"
npm start
```

The CLI listens on `127.0.0.1:8080`, keeps the metastore in `./catalog.sqlite` and places managed files in `./warehouse`. Run the following in a shell with the same token.

```sh
curl --fail http://127.0.0.1:8080/api/2.1/unity-catalog/catalogs \
  -H "Authorization: Bearer $UC_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"name":"retail"}'
```

For another application, run `npm pack` in this project and install the resulting archive with `npm install /path/to/unity-catalog-0.1.0.tgz`. The package provides the `unity-catalog` executable and a fetch-based client.

```ts
import { UnityCatalogClient } from 'unity-catalog/client';

const client = new UnityCatalogClient({
  endpoint: 'http://127.0.0.1:8080',
  token: process.env.UC_TOKEN!,
});
await client.create('schemas', { catalog_name: 'retail', name: 'sales' });
for await (const schema of client.iterate('schemas', { catalog_name: 'retail' })) {
  console.log(schema.full_name);
}
```

## Embed the catalog

```ts
import { createUnityCatalog, bearerTokens } from 'unity-catalog';

const owner = { id: 'alex', admin: true };
const token = process.env.UC_TOKEN;
if (!token) throw new Error('Set UC_TOKEN');

const app = await createUnityCatalog({
  database: ':memory:',
  authenticate: bearerTokens({ [token]: owner }),
});
try {
  const admin = app.as(owner);
  await admin.create('catalogs', { name: 'retail' });
  await admin.create('schemas', { catalog_name: 'retail', name: 'sales' });
  const orders = await admin.create('tables', {
    catalog_name: 'retail',
    schema_name: 'sales',
    name: 'orders',
    table_type: 'EXTERNAL',
    data_source_format: 'DELTA',
    storage_location: 's3://retail-data/sales/orders',
    columns: [{ name: 'id', type_name: 'INT' }],
  });
  console.log(orders.table_id);
} finally {
  await app.close();
}
```

Use `app.fetch(request)` with Fetch frameworks, `app.handler` with Node HTTP, or `await app.listen(8080)` for a dedicated listener. The trusted host supplies the identity to `app.as`. HTTP callers authenticate through the configured resolver.

## Guides

[Governance](docs/governance.md) · [Clients and protocols](docs/integrations.md) · [Operations](docs/operations.md) · [Orders example](examples/orders.mjs)

## Development

| Command | What it checks |
| --- | --- |
| `npm test` | Strict TypeScript, public types, SQLite, HTTP and client workflows |
| `npm run test:postgres` | The same suite with a private, disposable PostgreSQL cluster |
| `npm run test:local` | Built sibling checkouts for Iceberg, Delta, MLflow and OpenLineage |
| `npm run test:openapi` | Requests and responses across the upstream Unity operations |
| `npm run test:reference` | The Java Unity Catalog client and PyIceberg |
| `npm run test:packed` | Fresh archive install, typed consumer, example and CLI |
| `npm run coverage` | Local Node coverage report |

See [operations and verification](docs/operations.md) for prerequisites and storage behavior.

## License

[Apache License 2.0](LICENSE)
