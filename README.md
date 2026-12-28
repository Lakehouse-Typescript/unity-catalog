# Unity Catalog — Lakehouse metadata and access control in TypeScript

Manage Delta Lake tables, Apache Iceberg tables and MLflow model versions in one catalog. Run a REST server in Node.js or embed the catalog in your application. Store metadata in SQLite or PostgreSQL.

Node.js 22.15+ · [Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/unity-catalog/blob/main/FEATURES.md) · [Server and client examples](docs/usage.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Quick start

From the checkout, run the [orders example](examples/orders.mjs).

```sh
npm ci
npm run example
```

The example writes two orders to an Iceberg table and grants an analyst access. The HTTP client sees one order in the analyst’s region and the last four account digits.

```text
[ { order_id: 101, region: 'eu', account: '****2307' } ]
```

Change `attributes.region` in the example from `'eu'` to `'us'` and run it again. The same request returns order 102 with `****1099`. The region controls the visible row, and the account mask applies in both regions.

## Guides

[Start a server](docs/usage.md#run-a-server) · [Embed the catalog](docs/usage.md#embed-the-catalog) · [Row filters and masks](docs/governance.md#read-a-page-or-scan-every-row) · [Integrations](docs/integrations.md) · [Operations](docs/operations.md)
