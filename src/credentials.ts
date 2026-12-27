import { unseal } from './storage-keys.js';
import {
  createS3StorageCredentialVendor,
  createGcsStorageCredentialVendor,
  createAzureStorageCredentialVendor,
  type IcebergRestStorageCredentialContext,
} from 'iceberg-typescript/server';
import { createMetadata } from 'iceberg-typescript/metadata';
import { CatalogError, denied, invalid, missing, unsupported } from './errors.js';
import { rawAccess } from './governance.js';
import { describe, type Session, type Entity } from './store.js';
import { externalLocation, exclusive, location } from './locations.js';
import { oneOf, str, int, fullName } from './validate.js';
import { getVersion } from './models.js';
import type { Row, CredentialScope, CredentialProvider, Resource, TemporaryCredentials } from './types.js';

function context(scope: CredentialScope): IcebergRestStorageCredentialContext {
  return {
    request: new Request('https://unity.local/credentials', {
      headers: { 'X-Iceberg-Access-Delegation': 'vended-credentials' },
    }),
    identifier: { namespace: ['unity'], name: scope.id },
    access: scope.write ? 'read-write' : 'read-only',
    metadata: createMetadata(scope.url, { type: 'struct', 'schema-id': 0, fields: [] }),
  };
}

export function awsCredentials(
  options: {
    roleArn?: string;
    region?: string;
    externalId?: string;
    durationSeconds?: number;
    endpoint?: string;
  } = {},
): CredentialProvider {
  return async (scope) => {
    const role = scope.credential?.aws_iam_role;
    if (scope.credential && !role) invalid('Expected an AWS IAM role');
    const roleArn = role?.role_arn ?? options.roleArn;
    if (!roleArn) invalid('Configure an AWS role for this location');
    const provider = createS3StorageCredentialVendor({
      ...options,
      roleArn,
      ...(role?.external_id && { externalId: role.external_id }),
    });
    try {
      const [session] = await provider(context(scope));
      if (!session) throw new Error('Missing STS credentials');
      const c = session.config;
      return {
        expiration_time: Number(c['s3.session-token-expires-at-ms']),
        aws_temp_credentials: {
          access_key_id: c['s3.access-key-id']!,
          secret_access_key: c['s3.secret-access-key']!,
          session_token: c['s3.session-token']!,
        },
      };
    } finally {
      provider.close();
    }
  };
}

/** Downscope Google Application Default Credentials to the requested GCS prefix. */
export function googleCredentials(): CredentialProvider {
  const provider = createGcsStorageCredentialVendor();
  return async (scope) => {
    if (scope.credential) unsupported('Use a provider bound to this stored credential');
    const [session] = await provider(context(scope));
    if (!session) throw new Error('Missing GCS credentials');
    const c = session.config;
    return {
      expiration_time: Number(c['gcs.oauth2.token-expires-at']),
      gcp_oauth_token: { oauth_token: c['gcs.oauth2.token']! },
    };
  };
}

/** Obtain an Azure directory SAS with the default Azure identity. */
export function azureCredentials(options: { durationSeconds?: number } = {}): CredentialProvider {
  const provider = createAzureStorageCredentialVendor(options);
  return async (scope) => {
    if (scope.credential) unsupported('Use a provider bound to this stored credential');
    const [session] = await provider(context(scope));
    if (!session) throw new Error('Missing Azure credentials');
    const host = new URL(scope.url).hostname;
    return {
      expiration_time: Number(session.config['adls.sas-token-expires-at-ms.' + host]),
      azure_user_delegation_sas: { sas_token: session.config['adls.sas-token.' + host]! },
    };
  };
}

export async function scopeFor(s: Session, route: string, b: Row): Promise<CredentialScope> {
  let e: Entity;
  let scope: CredentialScope;
  const principal = s.user.id;
  if (route === 'temporary-table-credentials') {
    const operation = oneOf(b.operation, ['READ', 'READ_WRITE'], 'operation');
    e = await s.byId(str(b.table_id, 'table_id'));
    if (e.kind !== 'table' && e.kind !== 'staging' && e.kind !== 'iceberg_draft') missing('Unknown table');
    if (e.kind === 'iceberg_draft' && e.created_at <= s.draftCutoff) missing('Expired draft');
    await s.use(e);
    if (e.kind !== 'table') {
      if (e.owner !== principal && !s.user.admin) denied();
      await s.require(await s.parent(e), 'CREATE TABLE');
    } else {
      await s.require(e, 'SELECT');
      if (operation === 'READ_WRITE') await s.require(e, 'MODIFY');
      rawAccess(s, e);
    }
    if (!e.location) invalid('Expected a storage-backed table');
    scope = {
      principal,
      kind: 'table',
      id: e.id,
      url: e.location,
      operation,
      write: operation === 'READ_WRITE',
    };
  } else if (route === 'temporary-volume-credentials') {
    const operation = oneOf(b.operation, ['READ_VOLUME', 'WRITE_VOLUME'], 'operation');
    e = await s.byId(str(b.volume_id, 'volume_id'));
    if (e.kind !== 'volume') missing('Unknown volume');
    await s.use(e);
    await s.require(e, operation === 'WRITE_VOLUME' ? 'WRITE VOLUME' : 'READ VOLUME');
    scope = {
      principal,
      kind: 'volume',
      id: e.id,
      url: e.location!,
      operation,
      write: operation === 'WRITE_VOLUME',
    };
  } else if (route === 'temporary-model-version-credentials') {
    const operation = oneOf(b.operation, ['READ_MODEL_VERSION', 'READ_WRITE_MODEL_VERSION'], 'operation');
    e = await s.get('registered_model', fullName({ ...b, name: b.model_name }, 'registered_model'));
    await s.use(e);
    const write = operation === 'READ_WRITE_MODEL_VERSION';
    await s.require(e, write ? 'CREATE MODEL VERSION' : 'EXECUTE');
    const version = await getVersion(s, e, int(b.version, 'version', 1));
    if (
      write &&
      (version.status !== 'PENDING_REGISTRATION' ||
        (version.created_by !== principal && !(await s.can(e, 'MANAGE'))))
    )
      denied();
    if (!write && version.status !== 'READY') denied();
    scope = {
      principal,
      kind: 'model_version',
      id: version.id,
      url: version.storage_location,
      operation,
      write,
    };
  } else {
    const operation = oneOf(b.operation, ['PATH_READ', 'PATH_READ_WRITE', 'PATH_CREATE_TABLE'], 'operation');
    const url = location(b.url);
    e = (await externalLocation(s, url)) ?? denied('A registered external location is required');
    await s.require(e, operation === 'PATH_CREATE_TABLE' ? 'CREATE EXTERNAL TABLE' : 'READ FILES');
    if (operation === 'PATH_READ_WRITE') await s.require(e, 'WRITE FILES');
    await exclusive(s, url);
    scope = { principal, kind: 'path', id: e.id, url, operation, write: operation !== 'PATH_READ' };
  }
  const ext = await externalLocation(s, scope.url);
  if (ext) {
    if (!ext.details.credential_id) denied('Attach a storage credential to this external location');
    const cred = await s.byId(str(ext.details.credential_id, 'credential_id'));
    if (cred.internal.encrypted) {
      const secret = unseal(s, cred);
      scope.secret = cred.details.s3_compatible_access_key
        ? { secret_access_key: secret }
        : { private_key: secret };
    }
    scope.credential = describe(cred) as unknown as Resource<'credentials'>;
    scope.externalLocation = describe(ext) as unknown as Resource<'external-locations'>;
  }
  await s.audit(e, 'credentials.' + scope.operation);
  return scope;
}
export async function vend(
  provider: CredentialProvider | undefined,
  scope: CredentialScope,
): Promise<TemporaryCredentials> {
  if (!provider) unsupported('Configure a temporary credential provider');
  try {
    const {
      expiration_time,
      aws_temp_credentials: aws,
      azure_user_delegation_sas: azure,
      gcp_oauth_token: gcp,
    } = await provider(structuredClone(scope));
    if (
      !Number.isSafeInteger(expiration_time) ||
      expiration_time <= Date.now() ||
      [aws, azure, gcp].filter(Boolean).length !== 1
    )
      throw new Error();
    const base = { expiration_time, url: scope.url };
    if (aws)
      return {
        ...base,
        aws_temp_credentials: {
          access_key_id: str(aws.access_key_id, 'key'),
          secret_access_key: str(aws.secret_access_key, 'secret'),
          session_token: str(aws.session_token, 'token', 65536),
        },
      };
    if (azure)
      return { ...base, azure_user_delegation_sas: { sas_token: str(azure.sas_token, 'sas', 65536) } };
    return { ...base, gcp_oauth_token: { oauth_token: str(gcp?.oauth_token, 'token', 65536) } };
  } catch {
    throw new CatalogError(503, 'TEMPORARILY_UNAVAILABLE', 'Temporary credentials unavailable');
  }
}
export function icebergCredentials(c: TemporaryCredentials) {
  const aws = c.aws_temp_credentials;
  const config: Record<string, string> = {};
  if (aws) {
    config['s3.access-key-id'] = aws.access_key_id;
    config['s3.secret-access-key'] = aws.secret_access_key;
    config['s3.session-token'] = aws.session_token;
    config['s3.session-token-expires-at-ms'] = String(c.expiration_time);
  } else if (c.gcp_oauth_token) {
    config['gcs.oauth2.token'] = c.gcp_oauth_token.oauth_token;
    config['gcs.oauth2.token-expires-at'] = String(c.expiration_time);
  } else if (c.azure_user_delegation_sas) {
    const host = new URL(c.url!).hostname;
    config['adls.sas-token.' + host] = c.azure_user_delegation_sas.sas_token;
    config['adls.sas-token-expires-at-ms.' + host] = String(c.expiration_time);
  }
  return [{ prefix: c.url + '/', config }];
}
