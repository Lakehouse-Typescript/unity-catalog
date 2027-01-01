import type { OpenLineageEvent } from 'openlineage';

export const collections = {
  catalogs: 'catalog',
  schemas: 'schema',
  tables: 'table',
  volumes: 'volume',
  functions: 'function',
  models: 'registered_model',
  credentials: 'credential',
  'external-locations': 'external_location',
} as const;
export type Collection = keyof typeof collections;
export type Kind = (typeof collections)[Collection] | 'metastore';
export type Properties = Record<string, string>;
export type Scalar = string | number | boolean | null;
export type Row = Record<string, unknown>;
export type Awaitable<T> = T | Promise<T>;
export interface Principal {
  id: string;
  admin?: boolean;
  groups?: readonly string[];
  attributes?: Readonly<Record<string, Scalar>>;
}
export type Authenticate = (request: Request) => Awaitable<Principal | null | undefined>;

export const columnTypes = [
  'BOOLEAN',
  'BYTE',
  'SHORT',
  'INT',
  'LONG',
  'FLOAT',
  'DOUBLE',
  'DATE',
  'TIMESTAMP',
  'TIMESTAMP_NTZ',
  'STRING',
  'BINARY',
  'DECIMAL',
  'INTERVAL',
  'ARRAY',
  'STRUCT',
  'MAP',
  'VARIANT',
  'CHAR',
  'NULL',
  'USER_DEFINED_TYPE',
  'TABLE_TYPE',
  'GEOMETRY',
  'GEOGRAPHY',
] as const;
export type ColumnType = (typeof columnTypes)[number];
export interface Column {
  name: string;
  type_name?: ColumnType;
  type_text?: string;
  type_json?: string;
  type_precision?: number;
  type_scale?: number;
  type_interval_type?: string;
  nullable?: boolean;
  position?: number;
  partition_index?: number;
  comment?: string;
}
export interface Named {
  name: string;
  comment?: string;
  properties?: Properties;
}
export interface Scoped extends Named {
  catalog_name: string;
  schema_name: string;
}
export interface CatalogInput extends Named {
  storage_root?: string;
}
export interface SchemaInput extends CatalogInput {
  catalog_name: string;
}
export interface TableInput extends Scoped {
  table_type: 'MANAGED' | 'EXTERNAL' | 'VIEW' | 'METRIC_VIEW' | 'STREAMING_TABLE' | 'MATERIALIZED_VIEW';
  data_source_format?: 'ICEBERG' | 'DELTA' | 'PARQUET' | 'ORC' | 'AVRO' | 'TEXT' | 'JSON' | 'CSV';
  columns: Column[];
  storage_location?: string;
  metadata_location?: string;
  view_definition?: string;
  view_dependencies?: Row;
}
export interface VolumeInput extends Scoped {
  volume_type: 'MANAGED' | 'EXTERNAL';
  storage_location?: string;
}
export interface FunctionInput extends Scoped {
  input_params: { parameters?: Column[] };
  data_type: string;
  full_data_type: string;
  routine_body: string;
  routine_definition: string;
  routine_dependencies?: Row;
  return_params?: { parameters?: Column[] };
  parameter_style: string;
  is_deterministic: boolean;
  sql_data_access: string;
  is_null_call: boolean;
  security_type: string;
  specific_name: string;
  external_language?: string;
}
export interface CredentialInfo extends Named {
  purpose: 'STORAGE';
  aws_iam_role?: { role_arn: string; external_id?: string };
  s3_compatible_access_key?: { access_key_id: string; sts_endpoint?: string; role_arn?: string };
  gcp_service_account_key?: { email: string; private_key_id: string };
}
export type CredentialInput = Named & { purpose: 'STORAGE' } & (
    | { aws_iam_role: { role_arn: string } }
    | {
        s3_compatible_access_key: NonNullable<CredentialInfo['s3_compatible_access_key']> & {
          secret_access_key: string;
        };
      }
    | {
        gcp_service_account_key: NonNullable<CredentialInfo['gcp_service_account_key']> & {
          private_key: string;
        };
      }
  );
export interface ExternalLocationInput extends Named {
  url: string;
  credential_name: string;
  endpoint?: string;
  path_style_access?: boolean;
}
export interface Inputs {
  catalogs: CatalogInput;
  schemas: SchemaInput;
  tables: TableInput;
  functions: FunctionInput;
  volumes: VolumeInput;
  models: Scoped;
  credentials: CredentialInput;
  'external-locations': ExternalLocationInput;
}
export interface History {
  created_at: number;
  created_by: string;
  updated_at: number;
  updated_by: string;
}
export type Resource<C extends Collection> = (C extends 'credentials'
  ? CredentialInfo
  : C extends 'external-locations'
    ? Omit<ExternalLocationInput, 'credential_name'>
    : Inputs[C]) &
  History & {
    full_name: string;
    owner: string;
    tags?: Properties;
  } & {
    catalogs: { id: string; storage_location?: string };
    schemas: { schema_id: string; storage_location?: string };
    tables: { table_id: string };
    volumes: { volume_id: string; storage_location: string };
    functions: { function_id: string };
    models: { id: string; storage_location: string };
    credentials: { id: string };
    'external-locations': { id: string; credential_id?: string; credential_name?: string };
  }[C];
export type TableInfo = Resource<'tables'>;
export type Update = {
  new_name?: string;
  owner?: string;
  comment?: string | null;
  properties?: Properties;
  columns?: Column[];
  view_definition?: string;
  view_dependencies?: Row;
  url?: string;
  credential_name?: string;
  aws_iam_role?: { role_arn: string };
  s3_compatible_access_key?: NonNullable<CredentialInfo['s3_compatible_access_key']> & {
    secret_access_key: string;
  };
  gcp_service_account_key?: NonNullable<CredentialInfo['gcp_service_account_key']> & { private_key: string };
  endpoint?: string;
  path_style_access?: boolean;
};
export interface VersionInput {
  catalog_name: string;
  schema_name: string;
  model_name: string;
  source: string;
  run_id?: string;
  comment?: string;
}
export interface ModelVersion extends VersionInput, History {
  id: string;
  version: number;
  status: 'PENDING_REGISTRATION' | 'READY' | 'FAILED_REGISTRATION';
  storage_location: string;
}
export interface AuditEvent {
  id: string;
  ts: number;
  principal: string;
  action: string;
  kind: Kind | 'staging' | 'iceberg_draft';
  target: string;
  object_id: string;
}
export interface EventPage<T> {
  events: T[];
  next_page_token?: string;
}
export interface EventOptions {
  max_results?: number;
  page_token?: string;
  signal?: AbortSignal;
}
export interface AuditOptions extends EventOptions {
  target?: string;
}
export interface LineageOptions extends EventOptions {
  dataset: string;
  namespace?: string;
}
export interface RowPageOptions {
  limit?: number;
  page_token?: string;
  signal?: AbortSignal;
  /** Read a particular Delta log version, starting at zero. */
  delta_version?: number | bigint | string;
  /** Use bigint or decimal text for Iceberg IDs beyond JavaScript's safe integer range. */
  iceberg_snapshot_id?: number | bigint | string;
}
export interface RowPage<T extends Row = Row> {
  rows: T[];
  next_page_token?: string;
}
export interface RowReadContext {
  /** Requested Delta version or Iceberg snapshot ID, according to the table format. */
  readonly requestedVersion?: bigint;
  /** Identify the source revision before yielding rows. Confirm the selected ID for historical reads. */
  setSnapshot(revision: string, selectedVersion?: bigint): void;
}
export interface PageOptions {
  catalog_name?: string;
  schema_name?: string;
  page_token?: string;
  max_results?: number;
}
export type Page<C extends Collection> = {
  [
    K in C as K extends 'models'
      ? 'registered_models'
      : K extends 'external-locations'
        ? 'external_locations'
        : K
  ]: Resource<K>[];
} & { next_page_token?: string };
export const privileges = [
  'CREATE CATALOG',
  'USE CATALOG',
  'CREATE SCHEMA',
  'USE SCHEMA',
  'CREATE TABLE',
  'SELECT',
  'MODIFY',
  'CREATE FUNCTION',
  'EXECUTE',
  'CREATE VOLUME',
  'READ VOLUME',
  'WRITE VOLUME',
  'CREATE MODEL',
  'CREATE MODEL VERSION',
  'CREATE EXTERNAL LOCATION',
  'CREATE STORAGE CREDENTIAL',
  'READ FILES',
  'WRITE FILES',
  'CREATE EXTERNAL TABLE',
  'CREATE EXTERNAL VOLUME',
  'CREATE MANAGED STORAGE',
  'BROWSE',
  'MANAGE',
  'READ METADATA',
  'ALL PRIVILEGES',
] as const;
export type Privilege = (typeof privileges)[number];
export interface Change {
  principal: string;
  add?: readonly Privilege[];
  remove?: readonly Privilege[];
}
export interface Permissions {
  privilege_assignments: { principal: string; privileges: Privilege[] }[];
}
export type Condition =
  | { all: Condition[] }
  | { any: Condition[] }
  | { column: string; op: 'is_null' | 'is_not_null' }
  | { column: string; op: 'in'; values: Scalar[] }
  | ({ column: string; op: 'eq' | 'ne' | 'lt' | 'le' | 'gt' | 'ge' } & (
      { value: Scalar } | { attribute: string } | { principal: true }
    ));
export type Mask =
  { type: 'null' } | { type: 'redact'; value: Scalar } | { type: 'last4' } | { type: 'sha256' };
export interface Policy {
  filter?: Condition;
  masks?: Record<string, Mask>;
  exempt?: string[];
}
export type CredentialRequest =
  | { table_id: string; operation: 'READ' | 'READ_WRITE' }
  | { volume_id: string; operation: 'READ_VOLUME' | 'WRITE_VOLUME' }
  | {
      catalog_name: string;
      schema_name: string;
      model_name: string;
      version: number;
      operation: 'READ_MODEL_VERSION' | 'READ_WRITE_MODEL_VERSION';
    }
  | { url: string; operation: 'PATH_READ' | 'PATH_READ_WRITE' | 'PATH_CREATE_TABLE' };
export interface CredentialScope {
  principal: string;
  kind: 'table' | 'volume' | 'model_version' | 'path';
  id: string;
  url: string;
  write: boolean;
  operation: CredentialRequest['operation'];
  credential?: Resource<'credentials'>;
  /** Decrypted for the trusted provider only. */
  secret?: { secret_access_key: string } | { private_key: string };
  externalLocation?: Resource<'external-locations'>;
}
export interface TemporaryCredentials {
  expiration_time: number;
  url?: string;
  aws_temp_credentials?: { access_key_id: string; secret_access_key: string; session_token: string };
  azure_user_delegation_sas?: { sas_token: string };
  gcp_oauth_token?: { oauth_token: string };
}
export type CredentialProvider = (scope: CredentialScope) => Awaitable<TemporaryCredentials>;
export interface CatalogOptions {
  /** SQLite file, :memory:, or a PostgreSQL connection URI. */
  database?: string;
  warehouse?: string;
  authenticate: Authenticate;
  credentials?: CredentialProvider;
  /** Lifetime of an uncommitted Iceberg create draft. Defaults to six hours. */
  icebergDraftTtlMs?: number;
  /** 32-byte key for encrypted S3-compatible and GCP storage credentials. */
  credentialKey?: Uint8Array;
  /** Supplies raw rows from trusted storage. The server applies policy before returning rows. */
  readRows?: (
    table: TableInfo,
    signal: AbortSignal,
    context: RowReadContext,
  ) => Awaitable<Iterable<Row> | AsyncIterable<Row>>;
  /** Trusted object storage adapter. The default uses files inside the warehouse. */
  icebergIO?: {
    read(location: string): Promise<Uint8Array>;
    write(location: string, data: Uint8Array): Promise<void>;
  };
  lineage?: { emit(event: OpenLineageEvent): Promise<void> };
  maxRequestBytes?: number;
  onError?: (error: unknown) => void;
}
