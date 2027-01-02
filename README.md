# Unity Catalog - Manage access to Iceberg, Delta Lake and MLflow

Give analysts access to orders in their own region while keeping account numbers masked. Unity Catalog manages permissions for Delta Lake tables, Apache Iceberg tables and MLflow model versions in one place.

Run the catalog as a Node.js REST server or embed it in your application. Store metadata in SQLite or PostgreSQL.

Node.js 22.15+ · [Quick start](#quick-start) · [Install from source](#install-from-source) · [CLI](#command-line) · [Features](https://github.com/Lakehouse-Typescript/unity-catalog/blob/main/FEATURES.md) · [Server and client examples](docs/usage.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Quick start

Run the [orders example](examples/orders.mjs) from the repository root. It writes two orders to Iceberg, one in Europe and one in the US.

```sh
npm ci
npm run demo
```

The row filter uses the analyst’s region, `eu`, to select order 101. The column mask reveals the last four account digits.

```text
[ { order_id: 101, region: 'eu', account: '****2307' } ]
```

Change the analyst’s `attributes.region` from `'eu'` to `'us'` and run it again. The same request now returns order 102 with `****1099`. Both regions use the same mask.

## Command line

After `npm run build`, use `node dist/cli.js --help` for options or `node dist/cli.js --version` to check the version. The installed command is `unity-catalog`.

Use `--identities` to load users for the local catalog server. The [governed metrics example](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs/blob/main/docs/guides/independent-packages.md#check-governed-metrics) shows how a regional filter and masked account values carry through to a revenue total.

## Install from source

### Run the local CLI

After `npm install` and `npm run build` in the repository root, use these commands to see the options and version for `unity-catalog`.

```sh
npm run --silent cli -- --help
npm run --silent cli -- --version
```

### Test the npm archive

Pack the checkout and install the archive in a temporary project. The final command prints the version of `unity-catalog` from that project.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
"$app/node_modules/.bin/unity-catalog" --version
```

## Guides

[Start a server](docs/usage.md#run-a-server) · [Embed the catalog](docs/usage.md#embed-the-catalog) · [Row filters and masks](docs/governance.md#read-a-page-or-scan-every-row) · [Integrations](docs/integrations.md) · [Operations](docs/operations.md)
