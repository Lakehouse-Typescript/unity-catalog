# Operate and verify the server

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](usage.md)

[Configuration](#configuration) · [Storage credentials](#storage-credentials) · [Persistence and recovery](#persistence-and-recovery) · [Verification commands](#verification-commands)

## Configuration

| Option | CLI setting | Behavior |
| --- | --- | --- |
| Listener | `--host`, `--port` or `UC_HOST`, `UC_PORT` | Defaults to `127.0.0.1:8080`. Port 0 selects a free port. |
| Metastore | `--database` or `UC_DATABASE` | SQLite path or PostgreSQL connection URI. The CLI defaults to `./catalog.sqlite`. The library defaults to `:memory:`. |
| Managed root | `--warehouse` or `UC_WAREHOUSE` | Local directory or object storage URI. Defaults to `./warehouse`. |
| Administrator | `UC_TOKEN` | Bearer token for the `admin` principal |
| Additional identities | `--identities` or `UC_IDENTITIES_FILE` | JSON map of bearer tokens to principals, loaded at startup |
| Iceberg draft lifetime | `--iceberg-draft-ttl-ms` or `UC_ICEBERG_DRAFT_TTL_MS` | Set `icebergDraftTtlMs` in the embedded server. The default is 21,600,000 milliseconds (six hours). |
| Row reader | `--local-rows` | Opt in to scans of trusted Delta and Iceberg data inside the local warehouse |
| AWS | `UC_AWS_ROLE_ARN` | Enable scoped STS credential vending |
| Stored keys | `UC_CREDENTIAL_KEY` | Base64 encoding of a random 32-byte key |

Use an environment variable for PostgreSQL URIs that include credentials. Protect identity files with owner-only access. This example shows the file structure with placeholders for randomly generated tokens.

```json
{
  "<owner-token>": { "id": "alex", "admin": true },
  "<reader-token>": { "id": "mira", "groups": ["finance"], "attributes": { "region": "eu" } }
}
```

For an application identity service, supply a trusted `authenticate(request)` function returning a principal or `null`. The library accepts `maxRequestBytes` with a default of 4 MiB and an optional `onError` callback. Place a TLS endpoint in front of the listener for shared networks. The public `GET /health` endpoint reports process availability. Use an authenticated `GET /api/2.1/unity-catalog/metastore_summary` to check database access.

## Storage credentials

Set `credentials` on the embedded server to a trusted provider. It receives the authorized resource ID, principal, canonical URL, requested operation, write flag and matching external location. It returns one temporary credential and an absolute `expiration_time` in milliseconds. Configure the storage service to restrict access to the requested prefix and operation.

| Provider | Setup |
| --- | --- |
| `awsCredentials({ roleArn, region })` | Install `@aws-sdk/client-sts`. The provider intersects the role with an object-prefix session policy. A registered IAM role supplies its own ARN and generated external ID. |
| `googleCredentials()` | Install `google-auth-library` for Google Application Default Credentials with a prefix access boundary. |
| `azureCredentials()` | Install `@azure/identity`, `@azure/storage-blob` and `@azure/storage-file-datalake` for a directory-scoped user delegation SAS. |
| Custom provider | Return `aws_temp_credentials`, `gcp_oauth_token` or `azure_user_delegation_sas` for your storage service. |

For stored S3-compatible access keys or Google service account keys, configure `credentialKey` with 32 random bytes and provide a custom credential provider. The server encrypts key material with AES-256-GCM and binds it to the credential ID. Only the trusted provider receives the decrypted `scope.secret`. Credential responses contain public identifiers. Keep the encryption key in a separate secrets manager and retain it through restarts and restores. Rotate a stored credential by updating the complete key object.

Each external location points to one credential. Overlap checks protect table, model and volume directories. Path credential requests target unregistered areas of an external location. Force-deleting a credential detaches dependent locations. Attach a replacement to resume vending.

## Persistence and recovery

Each process uses one metastore. PostgreSQL writers take a transaction-scoped advisory lock and readers use a consistent snapshot. SQLite uses WAL and serializes local transactions per database file. These choices favor consistent metadata operations. Use PostgreSQL for multiple service processes and a shared warehouse for their table files.

Keep database backups, warehouse data and encryption keys together in the recovery plan. Quiesce writers while taking a coordinated backup. Use SQLite's backup API or a PostgreSQL dump and retain the referenced warehouse files. Restore into a separate instance first and verify the metastore ID, a sample table and an authenticated row read.

Iceberg metadata files are immutable. The database publishes the new pointers as one transaction. Failed publication can leave an unreferenced file for later storage cleanup. Deleting a catalog entry preserves table files. Use explicit storage lifecycle management for physical reclamation. A force delete of a schema or catalog removes descendant registrations and grants. Explicit Unity staging reservations last until promotion or release. Iceberg drafts expire independently. Each staging request clears expired draft registrations. A successful table creation closes competing drafts for that name. Include abandoned draft files in the warehouse lifecycle policy.

### Upgrade a version 1 metastore

Take a backup and stop the existing service instances. Start one upgraded instance first. On first open, the server upgrades the metastore to version 2 in one transaction. It indexes existing storage prefixes and records the filenames of outstanding Delta commits. Start the remaining instances with the same release. To roll back to the previous release, restore the version 1 backup.

Delta replay history starts with commits still outstanding at upgrade and includes every newly accepted commit for the lifetime of its table. For older backfilled commits, check the Delta log to confirm publication. To resume an interrupted creation from version 1, look up its reservation with `GET /staging-tables?full_name=retail.sales.orders` and release it before retrying.

## Verification commands

Run `npm ci` first. The default suite uses temporary SQLite files. Larger integration checks run on demand.

- `npm run test:postgres` uses `pg_config`, `initdb` and `pg_ctl` as an ordinary user. It starts a private Unix socket cluster in a temporary directory and stops it after the suite.
- `npm run test:openapi` fetches the upstream [Unity Catalog contract](https://github.com/unitycatalog/unitycatalog/blob/main/api/all.yaml). Set `UC_OPENAPI` to a local YAML file for repeatable offline checks. The script exercises a successful workflow for each operation and validates referenced JSON body schemas. Additional tests cover conflicts, access control and error cases.
- `npm run test:local` uses sibling builds of `iceberg-typescript`, `delta typescript`, `mlflow-typescript` and `openlineage-typescript`.
- `npm run test:reference` uses `UC_JAVA_CLASSPATH` for the Unity Catalog Java client and its dependencies, plus `PYTHON` for a Python interpreter containing PyIceberg and PyArrow. The verified setup used Unity Catalog client 0.6.0, PyIceberg 0.12.0 and PyArrow 26.0.1.
- `npm run test:packed` installs the npm archive in a temporary consumer, checks strict TypeScript declarations and runs the packaged CLI and example.
