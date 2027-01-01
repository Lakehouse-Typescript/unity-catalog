# Unity Catalog features

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#command-line) · [Guide](docs/usage.md)

## Organize lakehouse assets

- [Embed the catalog](docs/usage.md#embed-the-catalog) in a TypeScript application or [run a REST server](docs/usage.md#run-a-server) backed by SQLite or PostgreSQL.
- Connect [Iceberg](docs/integrations.md#iceberg) and [Delta Lake](docs/integrations.md#delta) clients and register [MLflow model versions](docs/integrations.md#mlflow) under three-part names.

## Govern access to rows

- [Grant access](docs/governance.md#give-an-analyst-access) to a role across catalogs, schemas and tables.
- Use the [orders example](examples/orders.mjs) to filter rows by the reader’s region and show the last four digits of each account.
- [Read a page or scan the table](docs/governance.md#read-a-page-or-scan-every-row) with the current grants, filters and masks applied to each page.
- [Pin a Delta version or Iceberg snapshot](docs/governance.md#read-a-historical-version) to resume a governed read across appends and restarts.

## Discover related data

- [Search by tag](docs/governance.md#discover-and-revoke) to find datasets with matching table or column metadata.
- Send [OpenLineage events](docs/integrations.md#openlineage) to index the input and output datasets of a run.
- [Read audit and lineage history](docs/governance.md#read-audit-and-lineage-history) page by page or resume a saved position after a restart.
