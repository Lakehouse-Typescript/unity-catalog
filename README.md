# Unity Catalog

Give analysts access to orders in their own region while keeping account numbers masked. Unity Catalog manages permissions for Delta Lake tables, Apache Iceberg tables and MLflow model versions in one place.

Run the catalog as a Node.js REST server or embed it in your application. Store metadata in SQLite or PostgreSQL.

Node.js 22.15+ · [Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/unity-catalog/blob/main/FEATURES.md) · [Server and client examples](docs/usage.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Quick start

Run the [orders example](examples/orders.mjs) from the repository root. It writes two orders to Iceberg, one in Europe and one in the US.

```sh
npm ci
npm run example
```

The row filter uses the analyst’s region, `eu`, to select order 101. The column mask reveals the last four account digits.

```text
[ { order_id: 101, region: 'eu', account: '****2307' } ]
```

Change the analyst’s `attributes.region` from `'eu'` to `'us'` and run it again. The same request now returns order 102 with `****1099`. Both regions use the same mask.

## Guides

[Start a server](docs/usage.md#run-a-server) · [Embed the catalog](docs/usage.md#embed-the-catalog) · [Row filters and masks](docs/governance.md#read-a-page-or-scan-every-row) · [Integrations](docs/integrations.md) · [Operations](docs/operations.md)
