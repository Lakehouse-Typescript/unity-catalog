# Connect lakehouse clients

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](usage.md)

[Unity Catalog](#unity-catalog) · [Iceberg](#iceberg) · [Delta](#delta) · [MLflow](#mlflow) · [OpenLineage](#openlineage)

Use the workspace origin for `endpoint`. The examples use a server at `http://127.0.0.1:8080`, a token in `UC_TOKEN` and a catalog named `retail`.

## Unity Catalog

The [upstream OpenAPI file](https://github.com/unitycatalog/unitycatalog/blob/main/api/all.yaml) defines the base path `/api/2.1/unity-catalog`. The typed client uses snake_case wire fields. Names are normalized to lowercase. Updates and lookups use the full name, such as `retail.sales.orders`.

| Collection | Contents and operations |
| --- | --- |
| `catalogs`, `schemas` | Create, list, inspect, rename, change ownership and delete |
| `tables` | External registration, managed locations, view definitions, column metadata, existence checks |
| `volumes` | Managed and external file locations |
| `functions` | SQL and external routine definitions, parameters and return types |
| `models` | Registered models, versions, finalization and lifecycle |
| `credentials`, `external-locations` | Storage identities and named URI prefixes |
| `permissions/{kind}/{full_name}` | Direct grants and atomic privilege changes |
| `temporary-{resource}-credentials` | Scoped table, volume, path and model-version access |

The server stores function and view definitions for execution by a host engine. Use `catalog_name` to list schemas, and both `catalog_name` and `schema_name` to list schema children. `max_results` and `page_token` control pagination. `client.iterate` follows the returned `next_page_token`.

Table updates preserve existing columns and properties when a client sends `columns: []` or `properties: {}`. Supply the current dependencies alongside a replacement view definition to retain them. Use the Delta commit endpoint for Delta comments, schemas and properties. Table renames and ownership changes use the Unity update endpoint.

Extensions include `/roles`, `/policies/{table}`, `/tags/{kind}/{full_name}`, `/search`, `/audit`, `/lineage` and `/tables/{full_name}/rows`. The [governance guide](governance.md) covers their behavior.

## Iceberg

The [Unity Iceberg REST endpoint](https://docs.databricks.com/aws/en/external-access/iceberg) is `/api/2.1/unity-catalog/iceberg-rest`. The warehouse parameter names the Unity catalog. Each single-part Iceberg namespace maps to one Unity schema.

```ts
import { UnityCatalog } from 'iceberg-typescript/unity-catalog';

const ice = await UnityCatalog.connect({
  workspaceUrl: 'http://127.0.0.1:8080',
  catalog: 'retail',
  credentials: {
    authHeaders: async () => [{ key: 'Authorization', value: 'Bearer ' + process.env.UC_TOKEN }],
  },
});
const tables = await ice.listTables(['sales']);
```

Use `ice.registerTable({ namespace: ['sales'], name: 'orders' }, metadataUrl)` to import an existing metadata file. The server reads and validates the metadata, records the pointer and exposes the Iceberg fields as Unity columns. A Unity registration can also carry a `metadata_location` within its `storage_location`. Use the Iceberg client for managed creation, schema evolution and atomic table changes.

The REST config advertises namespace operations, create and staged create, registration, loads with ETags, commits, atomic multi-table commits, renames and unregister. Clients plan scans from the returned metadata. Use `allowLocalFileIO: true` for trusted clients sharing the warehouse filesystem. Remote warehouses supply an `icebergIO` adapter with `read(uri)` and create-only `write(uri, bytes)` operations. Keep reads bounded and enforce the intended storage roots in that adapter.

For a table backed by Iceberg metadata, a Unity property update merges the supplied keys into a new Iceberg metadata file. Both clients read the same properties. The caller needs `MANAGE`, `SELECT` and `MODIFY` plus access to raw table metadata. Use Iceberg commits to remove individual keys.

```ts
await client.update('tables', 'retail.sales.orders', { properties: { domain: 'finance' } });
```

Each staged Iceberg create gets an independent managed directory. Retry an interrupted transaction with the same table name. The first successful commit publishes the table. Other drafts for that name close, and each remaining draft expires after six hours by default. Start a fresh create transaction when a draft expires.

## Delta

```ts
import { UnityCatalogClient } from 'delta-typescript';

const delta = new UnityCatalogClient({
  endpoint: 'http://127.0.0.1:8080',
  token: process.env.UC_TOKEN!,
});
const info = await delta.getTable('retail.sales.orders');
console.log(info.table_id, info.storage_location);
```

The Delta client uses `temporary-table-credentials` when opening a table. Configure a credential provider and a storage factory for its returned token. For trusted local data, the server's `localRows` adapter opens Delta files directly and enforces catalog policy. Install `delta-typescript` alongside the server for this adapter.

Managed staging starts with `POST /staging-tables`. Send the returned `id` to the credential route, write the initial data, and create a managed table using the same name and `staging_location` as its `storage_location`. The table becomes visible on promotion. Use `GET /staging-tables?full_name=retail.sales.orders` to recover a reservation ID, including one created before the upgrade. Release the reservation with `DELETE /staging-tables/{id}`.

The `/delta/preview/commits` preview route accepts coordinated commits and tracks up to 1,000 outstanding versions per table. The GET endpoint accepts the upstream JSON body or equivalent query fields. Backfill advances the stored watermark and keeps a compact record of the accepted version and filename. Replaying that pair returns success, including after restarts. A different filename at the same version returns HTTP 409. The server checks the conversion base before publishing a UniForm Iceberg pointer. Converted Delta tables support Iceberg reads and use Delta for writes.

## MLflow

Connect an MLflow registry client to the same origin. The server maps the `/api/2.0/mlflow/registered-models` and `/api/2.0/mlflow/model-versions` APIs to Unity models. Use three-part names.

```ts
import { MlflowClient } from 'mlflow-typescript/client';

const ml = new MlflowClient({ trackingUri: 'http://127.0.0.1:8080', token: process.env.UC_TOKEN! });
const name = 'retail.sales.forecast';
await ml.createRegisteredModel(name);
const version = await ml.createModelVersion(name, 'runs:/run-42/model');
await ml.setRegisteredModelAlias(name, 'champion', version.version);
```

MLflow registrations reference existing artifacts and start ready. Unity version uploads start in `PENDING_REGISTRATION`. Call `finalizeVersion` to publish the version for readers. Both APIs share the version counter. Keep experiment tracking, training and artifact serving with the MLflow host.

The latest-version endpoint selects the highest `READY` version in each requested stage. Search a single model by name and pass the returned token to read the next page. Version order defaults to descending. Use `orderBy: ['version ASC']` for ascending order.

```ts
const filter = "name = 'retail.sales.forecast'";
const first = await ml.searchModelVersions({ filter, maxResults: 20 });
if (first.nextPageToken) {
  const second = await ml.searchModelVersions({ filter, maxResults: 20, pageToken: first.nextPageToken });
  console.log(second.items);
}
```

## OpenLineage

Point an authenticated OpenLineage HTTP transport at the workspace origin. Administrator requests can post a single event at `/api/v1/lineage` or an array at `/api/v1/lineage/batch`. The server validates each event, retains its facets and indexes input and output datasets for lookup. Identical JSON deliveries share a record.

```ts
import { HttpTransport, OpenLineageClient } from 'openlineage';
import { createUnityCatalog } from 'unity-catalog';

const lineage = new OpenLineageClient({
  transport: new HttpTransport({ url: 'http://127.0.0.1:5000' }),
});
const app = await createUnityCatalog({ database: 'catalog.sqlite', authenticate: () => null, lineage });
try {
  const delivered = await app.flushLineage(100);
  console.log(delivered);
} finally {
  await app.close();
}
```

Each Iceberg metadata commit emits a `table.commit` event, including the first change to an imported table. Configure the sink on the writing instance to queue table changes in the same transaction as the catalog mutation. Call `flushLineage` from one delivery worker. Acknowledged events leave the queue and stay searchable. Retries preserve the original event and run ID. Use an idempotent sink for at-least-once delivery.
