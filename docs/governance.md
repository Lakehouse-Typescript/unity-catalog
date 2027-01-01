# Govern access to a dataset

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](usage.md)

[Give an analyst access](#give-an-analyst-access) · [Apply filters and masks](#apply-filters-and-masks) · [Read a page or scan every row](#read-a-page-or-scan-every-row) · [Discover and revoke](#discover-and-revoke) · [Read audit and lineage history](#read-audit-and-lineage-history)

A principal has an ID, optional groups and scalar attributes. The authentication callback supplies that identity on each request. The server resolves group and role membership from the authenticated identity and metastore.

## Give an analyst access

Here `admin` is a trusted client from `app.as(owner)`. The catalog, schema and table already exist.

```ts
const table = 'retail.sales.orders';
await admin.createRole('analysts', ['group:finance', 'mira']);
const principal = 'role:analysts';
await admin.grant('catalog', 'retail', [{ principal, add: ['USE CATALOG'] }]);
await admin.grant('schema', 'retail.sales', [{ principal, add: ['USE SCHEMA'] }]);
await admin.grant('table', table, [{ principal, add: ['SELECT'] }]);
```

A grant on a schema or catalog applies to its descendants. Use `group:finance` for groups established by your identity service and `role:analysts` for persisted roles. Add a role as a member of another role to include its members. The catalog checks each membership change for cycles. Object IDs keep grants attached through renames.

| Operation | Privileges |
| --- | --- |
| Enter a catalog or schema | `USE CATALOG` and, for a schema, `USE SCHEMA` |
| Register an asset | The matching `CREATE TABLE`, `CREATE FUNCTION`, `CREATE VOLUME` or `CREATE MODEL` privilege on the parent |
| Register external storage as a delegated creator | The matching external table, external volume or managed storage privilege on the enclosing location |
| Read rows or request read credentials | `SELECT` plus usage on both parents |
| Write a table | `SELECT` and `MODIFY` plus parent usage |
| Access volume files | `READ VOLUME` or `WRITE VOLUME` for the requested operation |
| Publish a model version | `CREATE MODEL VERSION` |
| Read a published model | `EXECUTE` |
| Change grants, policies or tags | Ownership, inherited administration or `MANAGE` |
| Discover names and comments | `BROWSE` and the `include_browse=true` query option |

Metastore administrators manage roles and ownership transfers. A creator owns the new object. Owners have privileges on that object and descendants. `ALL PRIVILEGES` covers ordinary privileges. Grant `MANAGE` separately for administration.

## Apply filters and masks

Configure `readRows: localRows(warehouse)` for local Iceberg and Delta scans. A host can supply its own `readRows(table, signal)` iterable for a different storage engine. The server resolves policy, applies the row predicate to each original row, projects registered columns and applies masks before the result limit.

```ts
await admin.setPolicy(table, {
  filter: { column: 'region', op: 'eq', attribute: 'region' },
  masks: {
    account: { type: 'last4' },
    email: { type: 'redact', value: 'private' },
  },
  exempt: ['alex'],
});
const rows = await app.as({ id: 'mira', attributes: { region: 'eu' } }).rows(table);
```

Combine predicates with `all` and `any`. Comparisons accept a literal `value`, an identity `attribute` or `principal: true`. Operators include `eq`, `ne`, `lt`, `le`, `gt`, `ge`, `in` with a `values` array, `is_null` and `is_not_null`. Comparisons require present operands of matching types. The null predicates handle null values explicitly. Masks support `null`, `redact`, `last4` and `sha256`. Hashing is deterministic, which enables matching repeated values. Use a constant or null mask for stronger redaction.

An active policy routes readers through `GET /tables/{full_name}/rows`. Direct Iceberg metadata loads, coordinated commits and temporary table credentials require an exemption while the policy applies. This includes administrators. Keep cloud IAM permissions and local filesystem access aligned with these rules. Storage credentials already issued remain usable until expiry. Use short sessions and a trusted storage provider.

The row endpoint defaults to 1,000 results and accepts a limit from 1 through 10,000. JSON represents bigint values as decimal strings. For a trusted embedded caller, `app.as` accepts a principal established by the host. Keep that method within the application trust boundary.

## Read a page or scan every row

Use `rows()` for a bounded array, `rowsPage()` for a page with a continuation token, and `iterateRows()` to read every match. Each page applies the current grants, filter and masks. The limit counts rows that match the filter.

```ts
const reader = app.as({ id: 'mira', attributes: { region: 'eu' } });
const first = await reader.rowsPage(table, { limit: 250 });
console.log(first.rows);
if (first.next_page_token) {
  const next = await reader.rowsPage(table, { limit: 250, page_token: first.next_page_token });
  console.log(next.rows);
}

for await (const row of reader.iterateRows(table, { limit: 2_000 })) {
  console.log(row);
}
```

Over HTTP, pass `next_page_token` back as `page_token`. The final page contains just `rows`. By default a token belongs to one table revision and reader context. Restart the scan after changes to the table, policy, reader context or source snapshot. Local reads check the Iceberg metadata pointer or the Delta table ID and version.

Use `iterateRows()` for a full scan. It keeps one reader open across pages and checks grants, policy and reader identity on each request. The server holds at most one matching row of lookahead per paused scan. Breaking out of the loop releases the reader. Pass an `AbortSignal` as `signal` for cancellation.

Use `rowsPage()` for independently replayable pages. Each request opens the source and skips previously matched rows. The same portable page token lets iteration resume after a server restart, a change of server, or 60 seconds of inactivity. Each server retains up to 128 paused iterators and uses portable pagination for additional scans.

Custom readers should pin a snapshot for the life of the iterator and yield a stable order on each request. Call `context.setSnapshot(revision)` before yielding the first row to check the revision when resuming from a portable token. A reader can report a changed revision during iteration to stop the scan.

### Read a historical version

With `localRows`, choose a retained Delta log version or Iceberg snapshot ID on `rows`, `rowsPage` or `iterateRows`. A pinned scan continues across appends and catalog restarts. Reuse the same selector on each manual page. The iterator carries it forward automatically.

```ts
const saved = { delta_version: 0, limit: 250 };
const page = await reader.rowsPage('retail.sales.orders', saved);
if (page.next_page_token) {
  const next = await reader.rowsPage('retail.sales.orders', { ...saved, page_token: page.next_page_token });
  console.log(next.rows);
}

const snapshot = { iceberg_snapshot_id: '7804501900398463260' };
for await (const row of reader.iterateRows('retail.sales.archive', snapshot)) console.log(row);
```

Pass a safe integer, bigint or decimal string. For HTTP requests use the `delta_version` or `iceberg_snapshot_id` query parameter with decimal digits. Source retention determines the available history.

Historical reads apply today's registered columns, grants, filters and masks. Iceberg field IDs and Delta column mapping follow renames. Newly added fields use the format's defaults or null. After a registered schema or policy change, start a fresh scan with the same selector to use the new projection.

A custom row reader receives the requested ID as `context.requestedVersion`, a bigint. Open that version and call `context.setSnapshot(stableRevision, selectedVersion)` with the actual ID before yielding rows, including for an empty result. Include the source identity and projection schema in the stable revision.

## Discover and revoke

```ts
await admin.setTags('table', table, { tier: 'gold' }, { account: { pii: 'yes' } });
const matches = await admin.search({ tag: 'pii', value: 'yes' });
await admin.updateRole('analysts', { remove: ['mira'] });
await admin.grant('table', table, [{ principal, remove: ['SELECT'] }]);
```

Search matches names, comments, object tags and column tags. Results follow visibility rules. Review direct grants with `permissions(kind, fullName)` and recent administrative actions with `GET /audit?target=retail.sales.orders`. Access decisions use current grants on the next request.

## Read audit and lineage history

Metastore administrators can follow every action on a table or find the jobs that read and wrote a dataset. Both histories start with the newest events.

```ts
for await (const event of admin.iterateAudit({ target: table })) {
  console.log(new Date(event.ts), event.principal, event.action);
}

const query = { dataset: table, max_results: 250 };
const first = await admin.lineagePage(query);
for (const event of first.events) console.log(event.eventTime);
if (first.next_page_token) {
  for await (const event of admin.iterateLineage({ ...query, page_token: first.next_page_token })) {
    console.log(event.eventTime);
  }
}
```

Use `auditPage` or `lineagePage` to checkpoint a scan. Each page returns `events` and includes `next_page_token` when more results follow. Pass it as `page_token` with the same filters, including after a restart. Each request accepts `max_results` from 1 to 1,000 and defaults to 100. Pass an `AbortSignal` as `signal` to cancel a read.

The HTTP endpoints are `GET /audit` with an optional `target` and `GET /lineage` with a required `dataset` and optional `namespace`. Pages resume after the last event by timestamp and ID. Start a fresh scan to see newer events. A late delivery with an earlier timestamp can appear on a later page.
